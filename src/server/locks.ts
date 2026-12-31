import { one, rows, type Tx } from './db.ts';
import { Refusal } from './refusal.ts';

/*
 * Every transaction locks in the same order, so no two can wait for each other:
 *   performance -> visitor address -> orders -> payments -> tickets -> seats
 * Moving or cancelling takes the performance exclusively; selling shares it.
 */

export interface PerformanceRow {
  id: string;
  production_id: string;
  starts_at: Date;
  status: 'on_sale' | 'cancelled';
  moved_at: Date | null;
}

export async function lockPerformance(
  c: Tx,
  id: string,
  mode: 'share' | 'update',
): Promise<PerformanceRow> {
  const row = await one<PerformanceRow>(
    c,
    `select id, production_id, starts_at, status, moved_at from performance where id = $1 for ${mode}`,
    [id],
  );
  if (!row) throw new Refusal('not_found', 'There is no such performance.');
  return row;
}

export interface OrderRow {
  id: string;
  reference: string;
  performance_id: string;
  channel: 'online' | 'counter';
  status: 'held' | 'paid' | 'released' | 'refunded';
  release_reason: string | null;
  total_minor: number;
  currency: string;
  hold_until: Date | null;
  created_at: Date;
  buyer_name: string | null;
  buyer_email: string | null;
}

export async function lockOrder(c: Tx, id: string): Promise<OrderRow> {
  const row = await one<OrderRow>(
    c,
    `select id, reference, performance_id, channel, status, release_reason, total_minor, currency,
            hold_until, created_at, buyer_name, buyer_email
       from sale_order where id = $1 for update`,
    [id],
  );
  if (!row) throw new Refusal('not_found', 'There is no such order.');
  return row;
}

export interface SeatRow {
  seat_id: number;
  zone: string;
  price_minor: number;
}

/** Locks the seats in seat order and returns their current prices. */
export async function lockSeats(
  c: Tx,
  performanceId: string,
  seatIds: number[],
): Promise<SeatRow[]> {
  await c.query(
    `select 1 from house_seat where performance_id = $1 and seat_id = any($2::int[])
      order by seat_id for update`,
    [performanceId, seatIds],
  );
  return rows<SeatRow>(
    c,
    `select h.seat_id, h.zone, z.price_minor
       from house_seat h join zone_price z using (performance_id, zone)
      where h.performance_id = $1 and h.seat_id = any($2::int[]) order by h.seat_id`,
    [performanceId, seatIds],
  );
}

export async function takenSeats(
  c: Tx,
  performanceId: string,
  seatIds: number[],
  at: Date,
): Promise<number[]> {
  const found = await rows<{ seat_id: number }>(
    c,
    `select seat_id from claim
      where performance_id = $1 and seat_id = any($2::int[])
        and during && tstzrange($3, null) order by seat_id`,
    [performanceId, seatIds, at],
  );
  return found.map((r) => r.seat_id);
}
