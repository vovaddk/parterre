/* A database for one test file, and short ways to put it into a state. */
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, inject } from 'vitest';
import { createPool, type Pool } from '../../src/server/db.ts';
import { type Hold, holdSeats } from '../../src/server/holds.ts';
import { startPayment } from '../../src/server/payments/checkout.ts';
import { type BankChoice, FakeBank } from '../../src/server/payments/fake-bank.ts';
import { createPerformance } from '../../src/server/performances.ts';

export const SECRET = 'webhook-secret';
export const PRICES = { A: 3800, B: 2900, C: 2000, D: 1200 };

export async function openWorld(connections = 10) {
  const name = `t_${randomUUID().replaceAll('-', '')}`;
  const template = inject('template');
  const at = (url: string, database: string) => {
    const u = new URL(url);
    u.pathname = `/${database}`;
    return u.href;
  };
  const admin = new pg.Client({ connectionString: at(inject('ownerUrl'), 'postgres') });
  await admin.connect();
  // CREATE DATABASE needs the template to itself, so test files take turns.
  await admin.query('select pg_advisory_lock(991)');
  await admin.query(`create database ${name} template ${template}`);
  await admin.query('select pg_advisory_unlock(991)');

  const appUrl = at(inject('appUrl'), name);
  const pool = createPool(appUrl, connections);
  const owner = createPool(at(inject('ownerUrl'), name), 3);
  const bank = new FakeBank(pool, SECRET, 'http://127.0.0.1:1');
  afterAll(async () => {
    await pool.end();
    await owner.end();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });

  const person = async (role: 'box_office' | 'admin' | 'door') => {
    const login = `${role}-${randomBytes(3).toString('hex')}`;
    const { rows } = await owner.query(
      `insert into staff (login, name, role, password_hash) values ($1, $1, $2, 'x') returning id`,
      [login, role],
    );
    return { id: rows[0].id as string, login };
  };
  const [cashier, admin1, doorkeeper] = await Promise.all([person('box_office'), person('admin'), person('door')]);

  let day = 0;
  const performance = (inDays?: number) =>
    createPerformance(
      pool,
      {
        productionId: 'a-short-history-of-fog',
        startsAt: new Date(Date.now() + (inDays ?? 2 + ++day) * 86_400_000),
        prices: PRICES,
      },
      admin1,
    );
  const hold = (performanceId: string, seatIds: number[], address = randomBytes(16)): Promise<Hold> =>
    holdSeats(pool, { performanceId, seatIds, addressKey: address });
  /** Opens a payment and lets the bank decide. Returns our payment id. */
  const payAtBank = async (orderId: string, choice: BankChoice = 'approve_silent'): Promise<string> => {
    const url = await startPayment(
      pool, bank, orderId, { name: 'Wren Abbot', email: 'wren@example.com' }, 'http://localhost/orders/x',
    );
    const checkout = await bank.decide(url.split('/').pop() as string, choice);
    return (checkout as { payment_id: string }).payment_id;
  };
  /** Moves an order into the past, as if this much time had gone by. */
  const age = (orderId: string, minutes: number) =>
    owner.query(
      `with o as (update sale_order set hold_until = hold_until - make_interval(mins => $2),
                         created_at = created_at - make_interval(mins => $2) where id = $1)
       update claim set during = tstzrange(lower(during) - make_interval(mins => $2),
                                           upper(during) - make_interval(mins => $2)) where order_id = $1`,
      [orderId, minutes],
    );
  return {
    pool, owner, bank, appUrl, performance, hold, payAtBank, age, person,
    cashier, admin: admin1, doorkeeper,
  };
}

export type World = Awaited<ReturnType<typeof openWorld>>;

/** Checks the two promises over the whole database, without using any application code. */
export async function auditDatabase(owner: Pool) {
  const twice = await owner.query(
    `select a.seat_id from claim a join claim b on a.performance_id = b.performance_id and a.seat_id = b.seat_id
        and a.id < b.id and a.during && b.during`,
  );
  const unexplained = await owner.query(
    `select p.id, p.received_minor from payment p where coalesce(p.received_minor, 0) <>
       (select coalesce(sum(price_minor), 0) from ticket where payment_id = p.id and status = 'valid')
     + (select coalesce(sum(amount_minor), 0) from refund where payment_id = p.id)`,
  );
  const seatless = await owner.query(
    `select t.id from ticket t join claim k on k.id = t.claim_id
      where (t.status = 'valid') <> (k.kind = 'sale' and upper_inf(k.during))`,
  );
  return { soldTwice: twice.rowCount, unexplained: unexplained.rowCount, seatless: seatless.rowCount };
}
export const CLEAN = { soldTwice: 0, unexplained: 0, seatless: 0 };
