import { randomBytes } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { holdSeats } from '../../src/server/holds.ts';
import { sellAtCounter } from '../../src/server/counter.ts';
import { Refusal } from '../../src/server/refusal.ts';
import { auditDatabase, CLEAN, openWorld } from './world.ts';

const BUYERS = 40;
const world = await openWorld(BUYERS);
const { pool, owner } = world;

const outcome = (results: PromiseSettledResult<unknown>[]) => {
  const refused = results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason);
  const surprises = refused.filter((e) => !(e instanceof Refusal && e.code === 'seats_taken'));
  return { won: results.length - refused.length, surprises };
};

describe('many buyers, the same seats, separate connections', () => {
  test(`${BUYERS} buyers want one seat: exactly one gets it`, async () => {
    const performance = await world.performance();
    // Every buyer really has a connection of their own before the race starts.
    const clients = await Promise.all(Array.from({ length: BUYERS }, () => pool.connect()));
    const pids = await Promise.all(clients.map(async (c) => (await c.query('select pg_backend_pid() as p')).rows[0].p));
    for (const c of clients) c.release();
    expect(new Set(pids).size).toBe(BUYERS);

    const results = await Promise.allSettled(
      Array.from({ length: BUYERS }, () => world.hold(performance, [101])),
    );
    expect(outcome(results)).toEqual({ won: 1, surprises: [] });
    expect(await auditDatabase(owner)).toEqual(CLEAN);
  });

  test('overlapping groups in mixed order: nobody deadlocks, nobody gets half a group', async () => {
    const performance = await world.performance();
    const groups = Array.from({ length: BUYERS }, (_, i) => {
      const from = 60 + (i % 7);
      const seats = [from, from + 1, from + 2, from + 3];
      return i % 2 ? seats : seats.reverse();
    });
    const results = await Promise.allSettled(groups.map((g) => world.hold(performance, g)));
    const { won, surprises } = outcome(results);
    expect(surprises).toEqual([]);
    expect(won).toBeGreaterThanOrEqual(1);
    const { rows } = await owner.query(
      `select order_id, count(*)::int as n from claim where performance_id = $1 group by order_id`,
      [performance],
    );
    expect(rows).toHaveLength(won);
    expect(rows.every((r) => r.n === 4)).toBe(true);
    expect(await auditDatabase(owner)).toEqual(CLEAN);
  });

  test('the website and the counter race for a seat', async () => {
    const performance = await world.performance();
    const results = await Promise.allSettled([
      ...Array.from({ length: 15 }, () => world.hold(performance, [7])),
      ...Array.from({ length: 15 }, () =>
        sellAtCounter(pool, {
          performanceId: performance, seatIds: [7], method: 'cash', expectedTotalMinor: 2900, staff: world.cashier,
        }),
      ),
    ]);
    expect(outcome(results)).toEqual({ won: 1, surprises: [] });
    expect(await auditDatabase(owner)).toEqual(CLEAN);
  });

  test('a hold that has just run out is taken over by exactly one buyer', async () => {
    const performance = await world.performance();
    const first = await world.hold(performance, [30, 31]);
    await world.age(first.orderId, 11);
    const results = await Promise.allSettled(
      Array.from({ length: BUYERS }, () => world.hold(performance, [30, 31])),
    );
    expect(outcome(results)).toEqual({ won: 1, surprises: [] });
    expect(await auditDatabase(owner)).toEqual(CLEAN);
  });

  test('without any application code the constraint alone keeps one owner per seat', async () => {
    const performance = await world.performance();
    const orders = await Promise.all(
      Array.from({ length: 5 }, (_, i) => world.hold(performance, [200 + i])),
    );
    const attempts = await Promise.allSettled(
      // No locks and no check beforehand: every connection inserts and hopes. They
      // deadlock, PostgreSQL removes one a second, and the last one gets the seat.
      orders.map((o) =>
        pool.query(
          `insert into claim (performance_id, seat_id, kind, order_id, price_minor, during)
           values ($1, 120, 'hold', $2, 100, tstzrange(now(), now() + interval '10 minutes'))`,
          [performance, o.orderId],
        ),
      ),
    );
    expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
    for (const a of attempts)
      if (a.status === 'rejected') expect(['23P01', '40P01']).toContain(a.reason.code);
    expect(await auditDatabase(owner)).toEqual(CLEAN);
  });

  test('this file would notice a missing constraint', async () => {
    const performance = await world.performance();
    const [a, b] = [await world.hold(performance, [1]), await world.hold(performance, [2])];
    const c = await owner.connect();
    try {
      await c.query('begin');
      await c.query('alter table claim drop constraint seat_has_one_owner');
      await c.query(`update claim set seat_id = 1 where order_id = any($1::uuid[])`, [[a.orderId, b.orderId]]);
      const { rows } = await c.query(
        `select 1 from claim a join claim b on a.performance_id = b.performance_id
            and a.seat_id = b.seat_id and a.id < b.id and a.during && b.during`,
      );
      expect(rows).toHaveLength(1);
    } finally {
      await c.query('rollback');
      c.release();
    }
  });
});

describe('limits on holding', () => {
  test('one address cannot hold more than 24 seats, not even with parallel requests', async () => {
    const performance = await world.performance();
    const address = randomBytes(16);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        world.hold(performance, [1, 2, 3, 4].map((n) => n + i * 4), address),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(6);
  });

  test('choosing again lets the earlier seats go in the same step', async () => {
    const performance = await world.performance();
    const address = randomBytes(16);
    const first = await world.hold(performance, [10, 11], address);
    // Seat 11 is in both choices, so it must pass from the old hold to the new one.
    await holdSeats(pool, { performanceId: performance, seatIds: [11, 12], addressKey: address, replacesToken: first.token });
    await world.hold(performance, [10]);
    await expect(world.hold(performance, [11])).rejects.toMatchObject({ code: 'seats_taken', seatIds: [11] });
  });

  test('a failed new choice keeps the earlier hold', async () => {
    const performance = await world.performance();
    const mine = await world.hold(performance, [20]);
    await world.hold(performance, [21]);
    await expect(
      holdSeats(pool, { performanceId: performance, seatIds: [21], addressKey: randomBytes(16), replacesToken: mine.token }),
    ).rejects.toMatchObject({ code: 'seats_taken' });
    await expect(world.hold(performance, [20])).rejects.toMatchObject({ code: 'seats_taken' });
  });

  test.each([
    [[], 'invalid'],
    [[1, 2, 3, 4, 5, 6, 7, 8, 9], 'too_many_seats'],
    [[99999], 'not_found'],
  ])('refuses the choice %j', async (seats, code) => {
    await expect(world.hold(await world.performance(), seats)).rejects.toMatchObject({ code });
  });

  test('online sales end 15 minutes before the start', async () => {
    const soon = await world.performance(14 / 1440);
    await expect(world.hold(soon, [1])).rejects.toMatchObject({ code: 'sales_closed' });
  });
});
