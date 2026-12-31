/* What the application's database role cannot do, even when the application is wrong. */
import { randomBytes } from 'node:crypto';
import { describe, expect, inject, test } from 'vitest';
import { hashPassword, logIn } from '../../src/server/auth.ts';
import { tx } from '../../src/server/db.ts';
import { sellAtCounter } from '../../src/server/counter.ts';
import { cancelPerformance } from '../../src/server/refunds.ts';
import { setPrices } from '../../src/server/performances.ts';
import { openWorld } from './world.ts';

const world = await openWorld(12);
const { pool, owner } = world;
const performance = await world.performance();
const { orderId } = await sellAtCounter(pool, {
  performanceId: performance, seatIds: [245, 246], method: 'card', expectedTotalMinor: 2400, staff: world.cashier,
});

describe('history', () => {
  test.each([
    `insert into history (actor, table_name, row_key, op) values ('staff:nobody', 'ticket', 'x', 'UPDATE')`,
    `update history set actor = 'someone else'`,
    `delete from history`,
    `truncate history`,
    `alter table history disable trigger all`,
  ])('the application may not: %s', async (sql) => {
    await expect(pool.query(sql)).rejects.toMatchObject({ code: '42501' });
  });

  test('the application may not attach the history trigger to a table of its own', async () => {
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query('create temporary table ticket (id text)');
      await expect(
        c.query('create trigger forge after insert on pg_temp.ticket for each row execute function write_history()'),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await c.query('rollback');
      c.release();
    }
  });

  test('a temporary table with the name of a real one does not mislead the money rule', async () => {
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query('create temporary table refund on commit drop as select * from public.refund limit 0');
      await c.query(`insert into pg_temp.refund (payment_id, amount_minor) select payment_id, price_minor from public.ticket where order_id = $1`, [orderId]);
      await c.query(`update public.ticket set status = 'void', voided_at = now() where order_id = $1`, [orderId]);
      await c.query(`update public.claim set during = tstzrange(lower(during), clock_timestamp()) where order_id = $1`, [orderId]);
      await expect(c.query('commit')).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('received 2400, tickets 0, refunds 0') });
    } finally {
      await c.query('rollback');
      c.release();
    }
  });

  test('after a migration the application may not make temporary tables at all', async () => {
    // Rights on a database are not copied with it, so this looks at the template that was really migrated.
    const { rows } = await owner.query(`select has_database_privilege('parterre_test_app', $1, 'TEMPORARY') as may`, [inject('template')]);
    expect(rows).toEqual([{ may: false }]);
  });

  test('even the owner is stopped by the trigger', async () => {
    await expect(owner.query(`delete from history`)).rejects.toThrow('history cannot be changed');
    await expect(owner.query(`truncate history`)).rejects.toThrow('history cannot be changed');
  });

  test('says who changed a price, from what and to what, and leaves out unchanged zones', async () => {
    await setPrices(pool, performance, { A: 4100, B: 2900 }, world.admin);
    const { rows } = await owner.query(
      `select actor, before->>'price_minor' as was, after->>'price_minor' as now from history
        where table_name = 'zone_price' and op = 'UPDATE' and row_key like $1`,
      [`${performance}%`],
    );
    expect(rows).toEqual([{ actor: `staff:${world.admin.login}`, was: '3800', now: '4100' }]);
  });

  test('holds no names, addresses, passwords or links', async () => {
    const h = await world.hold(performance, [1]);
    await world.payAtBank(h.orderId);
    const { rows } = await owner.query(
      `select 1 from history where concat(before, after) ~* 'wren|example.com|password|token|address'`,
    );
    expect(rows).toHaveLength(0);
  });
});

describe('tickets and money', () => {
  // Each is refused by the rule that is meant to refuse it, and not by some other one that happens to come first.
  const broken: [string, RegExp, string][] = [
    ['a ticket without money', /payment .*: received 2400, tickets 3600, refunds 0/, `
       with t as (select * from ticket where order_id = $1 limit 1),
            k as (insert into claim (performance_id, seat_id, kind, order_id, price_minor, during)
                  select performance_id, 100, 'sale', order_id, price_minor, tstzrange(clock_timestamp(), null) from t returning *)
       insert into ticket (number, order_id, payment_id, claim_id, performance_id, seat_id, price_minor)
       select 'X', t.order_id, t.payment_id, k.id, k.performance_id, k.seat_id, k.price_minor from t, k`],
    ['a ticket voided without a refund', /payment .*: received 2400, tickets 0, refunds 0/, `
       with t as (update ticket set status = 'void', voided_at = now() where order_id = $1 returning claim_id)
       update claim set during = tstzrange(lower(during), clock_timestamp()) where id in (select claim_id from t)`],
    ['a sold seat let go while the ticket is valid', /open sale is f, valid ticket is t/, `update claim set during = tstzrange(lower(during), clock_timestamp()) where order_id = $1`],
    ['a sale without a ticket', /open sale is t, valid ticket is f/, `insert into claim (performance_id, seat_id, kind, order_id, price_minor, during)
       select performance_id, 100, 'sale', order_id, price_minor, tstzrange(clock_timestamp(), null) from ticket where order_id = $1 limit 1`],
    ['a refund larger than the payment', /payment .*: received 2400, tickets 2400, refunds 1/, `insert into refund (payment_id, amount_minor, reason) select id, 1, 'x' from payment where order_id = $1`],
    ['a payment turned back into a failed one', /has succeeded and cannot change/, `update payment set status = 'failed', received_minor = null where order_id = $1`],
    ['a payment with another amount', /has succeeded and cannot change/, `update payment set received_minor = 1 where order_id = $1`],
    ['a ticket with another price', /cannot be rewritten/, `update ticket set price_minor = 1 where order_id = $1`],
  ];
  test.each(broken)('the database refuses %s', async (_, why, sql) => {
    const attempt = tx(pool, 'job', (c) => c.query(sql, [orderId]));
    await expect(attempt).rejects.toMatchObject({ code: '23514', message: expect.stringMatching(why) });
  });

  test.each(['ticket', 'payment', 'refund', 'claim', 'sale_order', 'performance', 'door_scan'])(
    'the application may not delete from %s',
    async (table) => {
      await expect(pool.query(`delete from ${table}`)).rejects.toMatchObject({ code: '42501' });
    },
  );

  test('the application may not make or change staff accounts', async () => {
    await expect(pool.query(`update staff set role = 'admin'`)).rejects.toMatchObject({ code: '42501' });
  });

  test('a void ticket stays void', async () => {
    const p = await world.performance();
    await sellAtCounter(pool, { performanceId: p, seatIds: [246], method: 'cash', expectedTotalMinor: 1200, staff: world.cashier });
    await cancelPerformance(pool, p, '', world.admin);
    await expect(
      pool.query(`update ticket set status = 'valid', voided_at = null where performance_id = $1`, [p]),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('logging in', () => {
  const add = async (login: string, active = true) =>
    owner.query(`insert into staff (login, name, role, password_hash, active) values ($1, $1, 'door', $2, $3)`, [
      login, await hashPassword('correct horse'), active,
    ]);

  test('right, wrong, unknown and closed accounts', async () => {
    await add('ada');
    await add('old', false);
    const from = randomBytes(16);
    expect(await logIn(pool, ' ADA ', 'correct horse', from)).toMatchObject({ login: 'ada', role: 'door' });
    expect(await logIn(pool, 'ada', 'wrong', from)).toBe('wrong');
    expect(await logIn(pool, 'nobody', 'correct horse', from)).toBe('wrong');
    expect(await logIn(pool, 'old', 'correct horse', from)).toBe('wrong');
  });

  test('thirty guesses sent at once: five are looked at, and other places can still log in', async () => {
    await add('bea');
    const from = randomBytes(16);
    const answers = await Promise.all(Array.from({ length: 30 }, () => logIn(pool, 'bea', 'guess', from)));
    expect(answers.filter((a) => a === 'wrong')).toHaveLength(5);
    expect(await logIn(pool, 'bea', 'correct horse', from)).toBe('too_many');
    expect(await logIn(pool, 'bea', 'correct horse', randomBytes(16))).toMatchObject({ login: 'bea' });
  });

  test('one address may guess at twenty logins and not more, also all at once', async () => {
    const from = randomBytes(16);
    const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => logIn(pool, `someone-${i}`, 'guess', from)));
    expect(answers.filter((a) => a === 'wrong')).toHaveLength(20);
    expect(answers.filter((a) => a === 'too_many')).toHaveLength(10);
    expect(await logIn(pool, 'someone-0', 'guess', randomBytes(16))).toBe('wrong');
  });
});
