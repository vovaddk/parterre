import { isUuid } from '../lib/uuid.ts';
import { lockedNow, one, type Pool, pgCode, type Queryable, rows, tx } from './db.ts';
import { lockPerformance, takenSeats } from './locks.ts';
import { Refusal } from './refusal.ts';

export interface Venue {
  name: string;
  time_zone: string;
  currency: string;
}

export const getVenue = async (q: Queryable): Promise<Venue> =>
  (await one<Venue>(q, `select name, time_zone, currency from venue`)) as Venue;

export interface Production {
  id: string;
  title: string;
  author: string;
  blurb: string;
  running_minutes: number;
  advisory: string | null;
  hue: string;
}

export const listProductions = (q: Queryable): Promise<Production[]> =>
  rows<Production>(q, `select * from production order by title`);

export interface PerformanceSummary {
  id: string;
  production_id: string;
  title: string;
  hue: string;
  starts_at: Date;
  status: 'on_sale' | 'cancelled';
  moved_at: Date | null;
  moved_from: Date | null;
  note: string | null;
  from_minor: number;
  to_minor: number;
  free: number;
  total: number;
  /** One character per seat in seat order: 1 is free, 0 is not. */
  house: string;
}

const SUMMARY = `
  select p.id, p.production_id, d.title, d.hue, p.starts_at, p.status, p.moved_at, p.moved_from, p.note,
         z.from_minor, z.to_minor, h.free, h.total, h.house
    from performance p
    join production d on d.id = p.production_id
    cross join lateral (select min(price_minor) as from_minor, max(price_minor) as to_minor
                          from zone_price where performance_id = p.id) z
    cross join lateral (
      select count(*)::int as total, count(*) filter (where k.seat_id is null)::int as free,
             string_agg(case when k.seat_id is null then '1' else '0' end, '' order by s.seat_id) as house
        from house_seat s
        left join claim k on k.performance_id = s.performance_id and k.seat_id = s.seat_id
                         and k.during @> clock_timestamp()
       where s.performance_id = p.id) h`;

export const listPerformances = (
  q: Queryable,
  range: { from: Date; to?: Date; limit?: number },
): Promise<PerformanceSummary[]> =>
  rows<PerformanceSummary>(
    q,
    `${SUMMARY} where p.starts_at >= $1 and ($2::timestamptz is null or p.starts_at < $2)
      order by p.starts_at limit $3`,
    [range.from, range.to ?? null, range.limit ?? 60],
  );

export async function getPerformance(
  q: Queryable,
  id: string,
): Promise<PerformanceSummary | undefined> {
  if (!isUuid(id)) return undefined;
  return one<PerformanceSummary>(q, `${SUMMARY} where p.id = $1`, [id]);
}

export interface HouseSeat {
  id: number;
  section: string;
  row_label: string;
  number: number;
  x: number;
  y: number;
  step_free: boolean;
  wheelchair: boolean;
  zone: string;
  zone_name: string;
  price_minor: number;
  state: 'free' | 'hold' | 'sale' | 'block';
}

export const getHouse = (q: Queryable, performanceId: string): Promise<HouseSeat[]> =>
  rows<HouseSeat>(
    q,
    `select s.id, s.section, s.row_label, s.number, s.x, s.y, s.step_free, s.wheelchair,
            h.zone, z.name as zone_name, p.price_minor, coalesce(k.kind, 'free') as state
       from house_seat h
       join seat s on s.id = h.seat_id
       join zone z on z.code = h.zone
       join zone_price p on p.performance_id = h.performance_id and p.zone = h.zone
       left join claim k on k.performance_id = h.performance_id and k.seat_id = h.seat_id
                        and k.during @> clock_timestamp()
      where h.performance_id = $1 order by s.id`,
    [performanceId],
  );

interface StaffActor {
  id: string;
  login: string;
}

const HALL_BUSY = 'The hall is in use at that time. Leave an hour before and 45 minutes after.';

export async function createPerformance(
  pool: Pool,
  input: { productionId: string; startsAt: Date; prices: Record<string, number> },
  staff: StaffActor,
): Promise<string> {
  try {
    return await tx(pool, `staff:${staff.login}`, async (c) => {
      if (input.startsAt <= (await lockedNow(c)))
        throw new Refusal('invalid', 'Choose a time in the future.');
      const zones = await rows<{ code: string }>(c, `select code from zone order by code`);
      if (zones.some((z) => !input.prices[z.code]))
        throw new Refusal('invalid', 'Give every price zone a price.');
      const { id } = (await one<{ id: string }>(
        c,
        `insert into performance (production_id, starts_at) values ($1, $2) returning id`,
        [input.productionId, input.startsAt],
      )) as { id: string };
      for (const z of zones)
        await c.query(`insert into zone_price values ($1, $2, $3)`, [id, z.code, input.prices[z.code]]);
      await c.query(`insert into house_seat select $1, id, zone from seat`, [id]);
      return id;
    });
  } catch (error) {
    if (pgCode(error) === '23P01') throw new Refusal('invalid', HALL_BUSY);
    if (pgCode(error) === '23503') throw new Refusal('invalid', 'There is no such play.');
    throw error;
  }
}

/** Tickets name the performance and not its time, so they stay valid after a move. */
export async function movePerformance(
  pool: Pool,
  id: string,
  startsAt: Date,
  note: string,
  staff: StaffActor,
): Promise<void> {
  try {
    await tx(pool, `staff:${staff.login}`, async (c) => {
      const performance = await lockPerformance(c, id, 'update');
      const now = await lockedNow(c);
      if (performance.status !== 'on_sale')
        throw new Refusal('not_allowed', 'A cancelled performance cannot be moved.');
      if (performance.starts_at <= now)
        throw new Refusal('not_allowed', 'This performance has started and cannot be moved.');
      if (startsAt <= now) throw new Refusal('invalid', 'Choose a time in the future.');
      if (startsAt.getTime() === performance.starts_at.getTime())
        throw new Refusal('invalid', 'That is the time it already has.');
      await c.query(
        `update performance set starts_at = $2, moved_from = starts_at, moved_at = $3, note = $4 where id = $1`,
        [id, startsAt, now, note],
      );
    });
  } catch (error) {
    if (pgCode(error) === '23P01') throw new Refusal('invalid', HALL_BUSY);
    throw error;
  }
}

/** New prices apply to seats chosen from now on. A running hold keeps the price it was shown. */
export async function setPrices(
  pool: Pool,
  id: string,
  prices: Record<string, number>,
  staff: StaffActor,
): Promise<void> {
  await tx(pool, `staff:${staff.login}`, async (c) => {
    const performance = await lockPerformance(c, id, 'update');
    if (performance.status !== 'on_sale')
      throw new Refusal('not_allowed', 'This performance has been cancelled.');
    for (const [zone, price] of Object.entries(prices))
      await c.query(
        `update zone_price set price_minor = $3
          where performance_id = $1 and zone = $2 and price_minor <> $3`,
        [id, zone, price],
      );
  });
}

export async function setBlocked(
  pool: Pool,
  id: string,
  seatIds: number[],
  blocked: boolean,
  note: string,
  staff: StaffActor,
): Promise<number> {
  const ids = [...new Set(seatIds)];
  if (ids.length === 0) throw new Refusal('invalid', 'Choose at least one seat.');
  try {
    return await tx(pool, `staff:${staff.login}`, async (c) => {
      const performance = await lockPerformance(c, id, 'share');
      if (performance.status !== 'on_sale')
        throw new Refusal('not_allowed', 'This performance has been cancelled.');
      await c.query(
        `select 1 from house_seat where performance_id = $1 and seat_id = any($2::int[])
          order by seat_id for update`,
        [id, ids],
      );
      const now = await lockedNow(c);
      if (!blocked) {
        const freed = await c.query(
          `update claim set during = tstzrange(lower(during), greatest(lower(during), $3::timestamptz))
            where performance_id = $1 and seat_id = any($2::int[]) and kind = 'block' and upper_inf(during)`,
          [id, ids, now],
        );
        return freed.rowCount ?? 0;
      }
      const taken = await takenSeats(c, id, ids, now);
      if (taken.length > 0)
        throw new Refusal(
          'seats_taken',
          'Some of these seats are held, sold or already off sale. Nothing was changed.',
          taken,
        );
      const done = await c.query(
        `insert into claim (performance_id, seat_id, kind, during, note)
         select $1, seat_id, 'block', tstzrange($3, null), $4 from unnest($2::int[]) as seat_id`,
        [id, ids, now, note || null],
      );
      return done.rowCount ?? 0;
    });
  } catch (error) {
    if (pgCode(error) === '23P01')
      throw new Refusal('seats_taken', 'One of these seats has just been taken. Nothing was changed.');
    if (pgCode(error) === '23503') throw new Refusal('not_found', 'One of these seats does not exist.');
    throw error;
  }
}
