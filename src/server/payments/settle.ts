import { readableCode } from '../../lib/codes.ts';
import { type Actor, lockedNow, one, type Pool, pgCode, rows, type Tx, tx } from '../db.ts';
import { lockOrder, lockPerformance, lockSeats, takenSeats } from '../locks.ts';

export interface Settlement {
  paymentId: string;
  status: 'succeeded' | 'failed';
  amountMinor: number;
  currency: string;
}

export type RefundReason =
  | 'seats_gone'
  | 'duplicate_payment'
  | 'amount_mismatch'
  | 'order_given_up'
  | 'performance_cancelled'
  | 'performance_started'
  | 'returned_at_counter'
  | 'performance_moved';

export type Outcome =
  | 'tickets_issued'
  | 'already_recorded'
  | 'failure_recorded'
  | 'unknown_payment'
  | `refund:${RefundReason}`;

/**
 * The only place where a provider's answer changes an order. Webhooks, the
 * buyer's return to the site and the reconciliation job all end up here, so
 * it does not matter which comes first, or how many times.
 */
export async function settlePayment(
  pool: Pool,
  news: Settlement,
  actor: Actor,
): Promise<Outcome> {
  const known = await one<{ order_id: string; performance_id: string }>(
    pool,
    `select p.order_id, o.performance_id from payment p join sale_order o on o.id = p.order_id
      where p.id = $1`,
    [news.paymentId],
  );
  if (!known) return 'unknown_payment';

  return tx(pool, actor, async (c): Promise<Outcome> => {
    const performance = await lockPerformance(c, known.performance_id, 'share');
    const order = await lockOrder(c, known.order_id);
    const payment = (await one<{ status: string; amount_minor: number; currency: string }>(
      c,
      `select status, amount_minor, currency from payment where id = $1 for update`,
      [news.paymentId],
    )) as { status: string; amount_minor: number; currency: string };

    if (payment.status === 'succeeded') return 'already_recorded';
    if (news.status === 'failed') {
      if (payment.status === 'failed') return 'already_recorded';
      await c.query(
        `update payment set status = 'failed', finished_at = clock_timestamp() where id = $1`,
        [news.paymentId],
      );
      return 'failure_recorded';
    }

    await c.query(
      `update payment set status = 'succeeded', received_minor = $2, currency = $3,
              finished_at = clock_timestamp() where id = $1`,
      [news.paymentId, news.amountMinor, news.currency],
    );
    // From here on the money exists. Every path below must end in tickets or in a refund;
    // the payment_is_explained trigger refuses the commit otherwise.
    const giveBack = async (reason: RefundReason): Promise<Outcome> => {
      await requestRefund(c, news.paymentId, news.amountMinor, reason);
      return `refund:${reason}`;
    };

    if (news.amountMinor !== order.total_minor || news.currency !== order.currency)
      return giveBack('amount_mismatch');
    if (order.status === 'paid' || order.status === 'refunded') return giveBack('duplicate_payment');
    if (performance.status === 'cancelled') return giveBack('performance_cancelled');
    if (order.status === 'released' && order.release_reason !== 'expired')
      return giveBack('order_given_up');

    const holds = await rows<{ id: string; seat_id: number; price_minor: number }>(
      c,
      `select id, seat_id, price_minor from claim where order_id = $1 and kind = 'hold' order by seat_id`,
      [order.id],
    );
    const seatIds = holds.map((h) => h.seat_id);
    await lockSeats(c, order.performance_id, seatIds);
    const now = await lockedNow(c);
    if (performance.starts_at <= now) return giveBack('performance_started');

    let sold: SoldSeat[];
    if (order.hold_until && order.hold_until > now) {
      sold = await rows<SoldSeat>(
        c,
        `update claim set kind = 'sale', during = tstzrange(lower(during), null)
          where order_id = $1 and kind = 'hold' returning id, seat_id, price_minor`,
        [order.id],
      );
    } else {
      // The hold ran out while the bank was busy. The seats may still be free.
      if ((await takenSeats(c, order.performance_id, seatIds, now)).length > 0)
        return giveBack('seats_gone');
      await c.query('savepoint claim_again');
      try {
        sold = await claimForSale(c, order.performance_id, order.id, holds, now);
      } catch (error) {
        if (pgCode(error) !== '23P01') throw error;
        await c.query('rollback to savepoint claim_again');
        return giveBack('seats_gone');
      }
    }

    await issueTickets(c, order.id, news.paymentId, order.performance_id, sold);
    await c.query(
      `update sale_order set status = 'paid', release_reason = null, closed_at = $2 where id = $1`,
      [order.id, now],
    );
    return 'tickets_issued';
  });
}

export interface SoldSeat {
  id: string;
  seat_id: number;
  price_minor: number;
}

export async function claimForSale(
  c: Tx,
  performanceId: string,
  orderId: string,
  seats: { seat_id: number; price_minor: number }[],
  now: Date,
): Promise<SoldSeat[]> {
  return rows<SoldSeat>(
    c,
    `insert into claim (performance_id, seat_id, kind, order_id, price_minor, during)
     select $1, s.id, 'sale', $2, s.price, tstzrange($3, null)
       from unnest($4::int[], $5::int[]) as s(id, price)
     returning id, seat_id, price_minor`,
    [performanceId, orderId, now, seats.map((s) => s.seat_id), seats.map((s) => s.price_minor)],
  );
}

export async function issueTickets(
  c: Tx,
  orderId: string,
  paymentId: string,
  performanceId: string,
  sold: SoldSeat[],
): Promise<void> {
  await c.query(
    `insert into ticket (number, order_id, payment_id, claim_id, performance_id, seat_id, price_minor)
     select t.number, $1, $2, t.claim_id, $3, t.seat_id, t.price
       from unnest($4::text[], $5::uuid[], $6::int[], $7::int[]) as t(number, claim_id, seat_id, price)`,
    [
      orderId,
      paymentId,
      performanceId,
      sold.map(() => readableCode()),
      sold.map((s) => s.id),
      sold.map((s) => s.seat_id),
      sold.map((s) => s.price_minor),
    ],
  );
}

/** Writes down that money is owed. Sending it is a separate step that can be repeated. */
export async function requestRefund(
  c: Tx,
  paymentId: string,
  amountMinor: number,
  reason: RefundReason,
  staffId?: string,
): Promise<string> {
  const row = await one<{ id: string }>(
    c,
    // Only a person at the counter hands cash back, or uses the card terminal, on the spot.
    // Any other refund of a counter sale waits until somebody there says that it is done.
    `insert into refund (payment_id, amount_minor, reason, requested_by, status, finished_at)
     select $1, $2, $3, $4,
            case when provider = 'counter' and $5 then 'succeeded' else 'requested' end,
            case when provider = 'counter' and $5 then clock_timestamp() end
       from payment where id = $1 returning id`,
    [paymentId, amountMinor, reason, staffId ?? null, reason === 'returned_at_counter'],
  );
  return (row as { id: string }).id;
}
