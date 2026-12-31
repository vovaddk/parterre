import { hashToken, newToken, readableCode } from '../lib/codes.ts';
import { type Actor, lockedNow, one, type Pool, pgCode, type Queryable, rows, type Tx, tx } from './db.ts';
import { lockOrder, lockPerformance, lockSeats, type OrderRow, takenSeats } from './locks.ts';
import { Refusal } from './refusal.ts';
import {
  HOLD_MINUTES,
  MAX_HELD_SEATS_PER_ADDRESS,
  MAX_SEATS_PER_ORDER,
  ONLINE_SALES_END_MINUTES,
} from './rules.ts';

export interface HoldRequest {
  performanceId: string;
  seatIds: number[];
  addressKey: Buffer;
  /** The visitor's earlier hold for this performance. It is let go in the same transaction. */
  replacesToken?: string | undefined;
}

export interface Hold {
  orderId: string;
  token: string;
  reference: string;
  holdUntil: Date;
}

const TAKEN = 'Someone else has just taken a seat you chose. Please choose again.';

export function checkSeatChoice(seatIds: number[]): number[] {
  const unique = [...new Set(seatIds)].sort((a, b) => a - b);
  if (unique.length === 0) throw new Refusal('invalid', 'Choose at least one seat.');
  if (unique.length > MAX_SEATS_PER_ORDER)
    throw new Refusal(
      'too_many_seats',
      `One order can have at most ${MAX_SEATS_PER_ORDER} seats. For a larger group, please ask the box office.`,
    );
  return unique;
}

export async function holdSeats(pool: Pool, request: HoldRequest): Promise<Hold> {
  const seatIds = checkSeatChoice(request.seatIds);
  try {
    return await tx(pool, 'buyer', async (c) => {
      const performance = await lockPerformance(c, request.performanceId, 'share');

      // Requests from one address take turns, otherwise ten at once would all pass the limit.
      await c.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `${request.performanceId}:${request.addressKey.toString('hex')}`,
      ]);

      const earlier = request.replacesToken
        ? await one<{ id: string }>(
            c,
            `select id from sale_order
              where token_hash = $1 and performance_id = $2 and status = 'held'`,
            [hashToken(request.replacesToken), request.performanceId],
          )
        : undefined;
      let earlierSeats: number[] = [];
      if (earlier) {
        const order = await lockOrder(c, earlier.id);
        if (order.status === 'held') earlierSeats = await heldSeatIds(c, order.id);
        else earlier.id = '';
      }

      const seats = (
        await lockSeats(c, request.performanceId, [...new Set([...seatIds, ...earlierSeats])])
      ).filter((s) => seatIds.includes(s.seat_id));
      if (seats.length !== seatIds.length)
        throw new Refusal('not_found', 'One of these seats does not exist.');

      const now = await lockedNow(c);
      if (performance.status !== 'on_sale')
        throw new Refusal('sales_closed', 'This performance has been cancelled.');
      if (performance.starts_at.getTime() - now.getTime() <= ONLINE_SALES_END_MINUTES * 60_000)
        throw new Refusal(
          'sales_closed',
          'Online sales for this performance have ended. The box office may still have seats.',
        );

      if (earlier?.id) await closeHold(c, earlier.id, now, 'given_up');

      const held = await one<{ n: number }>(
        c,
        `select count(*)::int as n from claim k join sale_order o on o.id = k.order_id
          where o.performance_id = $1 and o.address_key = $2 and o.status = 'held'
            and k.kind = 'hold' and k.during @> $3::timestamptz`,
        [request.performanceId, request.addressKey, now],
      );
      if ((held?.n ?? 0) + seatIds.length > MAX_HELD_SEATS_PER_ADDRESS)
        throw new Refusal(
          'too_many_seats',
          'Too many seats are being held from your network. Finish or give up an earlier order first.',
        );

      const taken = await takenSeats(c, request.performanceId, seatIds, now);
      if (taken.length > 0) throw new Refusal('seats_taken', TAKEN, taken);

      const token = newToken();
      const holdUntil = new Date(now.getTime() + HOLD_MINUTES * 60_000);
      const reference = readableCode();
      const total = seats.reduce((sum, s) => sum + s.price_minor, 0);
      const order = await one<{ id: string }>(
        c,
        `insert into sale_order (reference, token_hash, performance_id, channel, status, total_minor,
                                 currency, hold_until, address_key)
         values ($1, $2, $3, 'online', 'held', $4, (select currency from venue), $5, $6) returning id`,
        [reference, hashToken(token), request.performanceId, total, holdUntil, request.addressKey],
      );
      const orderId = (order as { id: string }).id;
      await c.query(
        `insert into claim (performance_id, seat_id, kind, order_id, price_minor, during)
         select $1, s.id, 'hold', $2, s.price, tstzrange($3, $4)
           from unnest($5::int[], $6::int[]) as s(id, price)`,
        [
          request.performanceId,
          orderId,
          now,
          holdUntil,
          seats.map((s) => s.seat_id),
          seats.map((s) => s.price_minor),
        ],
      );
      return { orderId, token, reference, holdUntil };
    });
  } catch (error) {
    // The locks make this unlikely; the constraint makes a double sale impossible.
    if (pgCode(error) === '23P01') throw new Refusal('seats_taken', TAKEN, []);
    throw error;
  }
}

export async function heldSeatIds(c: Tx, orderId: string): Promise<number[]> {
  const found = await rows<{ seat_id: number }>(
    c,
    `select seat_id from claim where order_id = $1 and kind = 'hold' order by seat_id`,
    [orderId],
  );
  return found.map((r) => r.seat_id);
}

/** Ends a hold now. The caller has locked the order and its seats. */
async function closeHold(c: Tx, orderId: string, now: Date, reason: string): Promise<void> {
  await c.query(
    `update claim set during = tstzrange(lower(during), greatest(lower(during), $2::timestamptz))
      where order_id = $1 and kind = 'hold' and upper(during) > $2::timestamptz`,
    [orderId, now],
  );
  await c.query(
    `update sale_order set status = 'released', release_reason = $3, closed_at = $2 where id = $1`,
    [orderId, now, reason],
  );
}

export async function giveUpHold(pool: Pool, orderId: string, actor: Actor = 'buyer'): Promise<void> {
  const found = await one<{ performance_id: string }>(
    pool,
    `select performance_id from sale_order where id = $1`,
    [orderId],
  );
  if (!found) throw new Refusal('not_found', 'There is no such order.');
  await tx(pool, actor, async (c) => {
    await lockPerformance(c, found.performance_id, 'share');
    const order = await lockOrder(c, orderId);
    if (order.status !== 'held') return;
    await lockSeats(c, order.performance_id, await heldSeatIds(c, orderId));
    await closeHold(c, orderId, await lockedNow(c), 'given_up');
  });
}

/**
 * Marks orders whose hold has run out. Seats are already free without this,
 * because the range has ended; it only keeps the order list tidy.
 */
export async function markExpiredHolds(pool: Pool): Promise<number> {
  return tx(pool, 'job', async (c) => {
    const done = await c.query(
      `update sale_order set status = 'released', release_reason = 'expired', closed_at = hold_until
        where id in (select id from sale_order where status = 'held' and hold_until <= clock_timestamp()
                      order by id limit 200 for update skip locked)`,
    );
    return done.rowCount ?? 0;
  });
}

export async function findOrderByToken(q: Queryable, token: string): Promise<OrderRow | undefined> {
  if (!/^[\w-]{32}$/.test(token)) return undefined;
  return one<OrderRow>(
    q,
    `select id, reference, performance_id, channel, status, release_reason, total_minor, currency,
            hold_until, created_at, buyer_name, buyer_email
       from sale_order where token_hash = $1`,
    [hashToken(token)],
  );
}

/**
 * Best free seats next to each other: nearest to the middle of the row and to
 * the third row of the stalls. Works without a seat plan, so it is also the
 * quickest way for somebody who uses a screen reader.
 */
export async function bestSeats(
  q: Queryable,
  performanceId: string,
  count: number,
  zone?: string,
): Promise<number[]> {
  const free = await rows<{ id: number; section: string; row_label: string; x: number; y: number }>(
    q,
    `select s.id, s.section, s.row_label, s.x, s.y
       from house_seat h join seat s on s.id = h.seat_id
      where h.performance_id = $1 and ($2::text is null or h.zone = $2) and not s.wheelchair
        and not exists (select 1 from claim k where k.performance_id = h.performance_id
                         and k.seat_id = h.seat_id and k.during && tstzrange(clock_timestamp(), null))
      order by s.section, s.row_label, s.x`,
    [performanceId, zone ?? null],
  );
  let best: { ids: number[]; cost: number } | undefined;
  for (let i = 0; i + count <= free.length; i++) {
    const run = free.slice(i, i + count);
    const together = run.every((seat, k) => {
      const before = run[k - 1];
      return (
        !before ||
        (before.section === seat.section &&
          before.row_label === seat.row_label &&
          seat.x - before.x < 1.3) // a wider gap is an aisle
      );
    });
    if (!together) continue;
    const cost = run.reduce((sum, s) => sum + Math.abs(s.x) + Math.abs(s.y - 3) * 0.8, 0);
    if (!best || cost < best.cost) best = { ids: run.map((s) => s.id), cost };
  }
  return best?.ids ?? [];
}
