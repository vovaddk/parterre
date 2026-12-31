import { type Actor, lockedNow, one, type Pool, rows, type Tx, tx } from './db.ts';
import { lockOrder, lockPerformance, lockSeats } from './locks.ts';
import type { PaymentProvider } from './payments/provider.ts';
import { type RefundReason, requestRefund } from './payments/settle.ts';
import { Refusal } from './refusal.ts';
import { canStillCancel } from './rules.ts';

interface TicketRow {
  id: string;
  payment_id: string;
  claim_id: string;
  seat_id: number;
  price_minor: number;
  status: 'valid' | 'void';
}

/** Voids tickets, frees their seats and writes one refund per payment. */
async function voidTickets(
  c: Tx,
  tickets: TicketRow[],
  now: Date,
  reason: RefundReason,
  staffId?: string,
): Promise<number> {
  const byPayment = Map.groupBy(tickets, (t) => t.payment_id);
  let total = 0;
  for (const [paymentId, group] of byPayment) {
    const amount = group.reduce((sum, t) => sum + t.price_minor, 0);
    total += amount;
    const refundId = await requestRefund(c, paymentId, amount, reason, staffId);
    await c.query(
      `update ticket set status = 'void', voided_at = $2, void_reason = $3, refund_id = $4
        where id = any($1::uuid[])`,
      [group.map((t) => t.id), now, reason, refundId],
    );
  }
  await c.query(
    `update claim set during = tstzrange(lower(during), greatest(lower(during), $2::timestamptz))
      where id = any($1::uuid[])`,
    [tickets.map((t) => t.claim_id), now],
  );
  return total;
}

export interface RefundRequest {
  orderId: string;
  ticketIds: string[];
  by: { kind: 'staff'; id: string; login: string } | { kind: 'buyer' };
}

/** Returns the refunded amount in pence. */
export async function refundTickets(pool: Pool, request: RefundRequest): Promise<number> {
  const ids = [...new Set(request.ticketIds)];
  if (ids.length === 0) throw new Refusal('invalid', 'Choose at least one ticket to refund.');
  const found = await one<{ performance_id: string }>(
    pool,
    `select performance_id from sale_order where id = $1`,
    [request.orderId],
  );
  if (!found) throw new Refusal('not_found', 'There is no such order.');
  const actor: Actor = request.by.kind === 'staff' ? `staff:${request.by.login}` : 'buyer';

  return tx(pool, actor, async (c) => {
    const performance = await lockPerformance(c, found.performance_id, 'share');
    const order = await lockOrder(c, request.orderId);
    await c.query(`select 1 from payment where order_id = $1 order by id for update`, [order.id]);
    const tickets = await rows<TicketRow>(
      c,
      `select id, payment_id, claim_id, seat_id, price_minor, status from ticket
        where order_id = $1 and id = any($2::uuid[]) order by id for update`,
      [order.id, ids],
    );
    if (tickets.length !== ids.length)
      throw new Refusal('not_found', 'One of these tickets is not part of this order.');
    if (tickets.some((t) => t.status === 'void'))
      throw new Refusal('not_allowed', 'One of these tickets has already been refunded.');
    await lockSeats(c, order.performance_id, tickets.map((t) => t.seat_id));

    const now = await lockedNow(c);
    if (performance.starts_at <= now)
      throw new Refusal('not_allowed', 'The performance has started, so tickets cannot be refunded.');
    if (request.by.kind === 'buyer' && !(performance.moved_at && performance.moved_at > order.created_at))
      throw new Refusal(
        'not_allowed',
        'Tickets can be refunded online only when the performance has been moved. Please ask the box office.',
      );
    const used = await one(
      c,
      `select 1 from door_scan where ticket_id = any($1::uuid[]) and let_in and evening = $2 limit 1`,
      [ids, performance.starts_at],
    );
    if (used)
      throw new Refusal('not_allowed', 'One of these tickets has been used at the door.');

    const total = await voidTickets(
      c,
      tickets,
      now,
      request.by.kind === 'staff' ? 'returned_at_counter' : 'performance_moved',
      request.by.kind === 'staff' ? request.by.id : undefined,
    );
    await c.query(
      `update sale_order set status = 'refunded', closed_at = $2
        where id = $1 and not exists (select 1 from ticket where order_id = $1 and status = 'valid')`,
      [order.id, now],
    );
    return total;
  });
}

/** Everything a cancelled performance needs, in one transaction. */
export async function cancelPerformance(
  pool: Pool,
  performanceId: string,
  note: string,
  staff: { id: string; login: string },
): Promise<{ tickets: number; refundedMinor: number; atCounterMinor: number }> {
  return tx(pool, `staff:${staff.login}`, async (c) => {
    // Exclusive: waits for sales in progress and keeps new ones out until the commit.
    const performance = await lockPerformance(c, performanceId, 'update');
    if (performance.status === 'cancelled')
      throw new Refusal('not_allowed', 'This performance has already been cancelled.');
    const now = await lockedNow(c);
    if (!canStillCancel(performance.starts_at, now))
      throw new Refusal('not_allowed', 'This performance is over.');

    await c.query(`select 1 from sale_order where performance_id = $1 order by id for update`, [
      performanceId,
    ]);
    const tickets = await rows<TicketRow>(
      c,
      `select id, payment_id, claim_id, seat_id, price_minor, status from ticket
        where performance_id = $1 and status = 'valid' order by payment_id, id for update`,
      [performanceId],
    );
    const refundedMinor = await voidTickets(c, tickets, now, 'performance_cancelled', staff.id);
    await c.query(
      `update claim set during = tstzrange(lower(during), greatest(lower(during), $2::timestamptz))
        where performance_id = $1 and during && tstzrange($2, null)`,
      [performanceId, now],
    );
    await c.query(
      `update sale_order set closed_at = $2,
              release_reason = case when status = 'held' then 'performance_cancelled' else release_reason end,
              status = case when status = 'held' then 'released' else 'refunded' end
        where performance_id = $1 and status in ('held', 'paid')`,
      [performanceId, now],
    );
    await c.query(
      `update performance set status = 'cancelled', cancelled_at = $2, note = $3 where id = $1`,
      [performanceId, now, note],
    );
    const counter = await one<{ minor: number }>(
      c,
      `select coalesce(sum(r.amount_minor), 0)::int as minor
         from refund r join payment p on p.id = r.payment_id join sale_order o on o.id = p.order_id
        where o.performance_id = $1 and p.provider = 'counter' and r.status = 'requested'`,
      [performanceId],
    );
    return { tickets: tickets.length, refundedMinor, atCounterMinor: counter?.minor ?? 0 };
  });
}

const MAX_ATTEMPTS = 8;

/**
 * Sends refunds that are due. A refund is marked as sent before the bank is
 * asked, and its id is the idempotency key, so after a crash it is simply
 * asked for again.
 */
export async function sendRefunds(pool: Pool, provider: PaymentProvider): Promise<number> {
  const due = await tx(pool, 'job', (c) =>
    rows<{ id: string; payment_id: string; amount_minor: number; currency: string; attempts: number }>(
      c,
      `update refund r set status = 'sent', attempts = attempts + 1,
              next_attempt_at = clock_timestamp() + make_interval(secs => 60 * power(2, least(attempts, 8))::int)
         from payment p
        where p.id = r.payment_id and p.provider = $1
          and r.id in (select w.id from refund w join payment y on y.id = w.payment_id
                        where w.status in ('requested', 'sent') and y.provider = $1
                          and w.next_attempt_at <= clock_timestamp()
                        order by w.id limit 20 for update of w skip locked)
        returning r.id, r.payment_id, r.amount_minor, p.currency, r.attempts`,
      [provider.name],
    ),
  );
  let sent = 0;
  for (const r of due) {
    try {
      const answer = await provider.refund({
        refundId: r.id,
        paymentId: r.payment_id,
        amountMinor: r.amount_minor,
        currency: r.currency,
      });
      if (answer.status !== 'succeeded') continue; // asked again at next_attempt_at
      await tx(pool, 'job', (c) =>
        c.query(
          `update refund set status = 'succeeded', finished_at = clock_timestamp(), last_error = null where id = $1`,
          [r.id],
        ),
      );
      sent++;
    } catch (error) {
      await tx(pool, 'job', (c) =>
        c.query(
          `update refund set last_error = $2, status = case when $3 then 'failed' else 'sent' end
            where id = $1 and status = 'sent'`,
          [r.id, String((error as Error).message).slice(0, 300), r.attempts >= MAX_ATTEMPTS],
        ),
      );
    }
  }
  return sent;
}

/** Somebody at the counter has given the money of a counter sale back. The history keeps who it was. */
export async function handBack(pool: Pool, refundId: string, staff: { login: string }): Promise<{ orderId: string; amountMinor: number }> {
  return tx(pool, `staff:${staff.login}`, async (c) => {
    const done = await one<{ order_id: string; amount_minor: number }>(
      c,
      `update refund r set status = 'succeeded', finished_at = clock_timestamp()
         from payment p
        where p.id = r.payment_id and p.provider = 'counter' and r.id = $1 and r.status = 'requested'
        returning p.order_id, r.amount_minor`,
      [refundId],
    );
    if (!done) throw new Refusal('not_allowed', 'This money has already been handed back.');
    return { orderId: done.order_id, amountMinor: done.amount_minor };
  });
}

/** An administrator asks for a failed refund to be tried again. */
export async function retryRefund(pool: Pool, refundId: string, login: string): Promise<void> {
  await tx(pool, `staff:${login}`, async (c) => {
    const done = await c.query(
      `update refund set status = 'requested', attempts = 0, next_attempt_at = clock_timestamp()
        where id = $1 and status = 'failed'`,
      [refundId],
    );
    if (done.rowCount === 0) throw new Refusal('not_allowed', 'This refund is not waiting for a retry.');
  });
}
