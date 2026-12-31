/*
 * Everybody does everything at once, in random order, on a hall with 12 seats
 * in play. The rules are then checked with plain SQL. The seed is printed, so a
 * failure can be looked at again (timing still differs from run to run).
 */
import { randomInt, randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { recordScans } from '../../src/server/door.ts';
import { sellAtCounter } from '../../src/server/counter.ts';
import { giveUpHold } from '../../src/server/holds.ts';
import { checkSilentPayments, runJobs } from '../../src/server/jobs.ts';
import { settlePayment } from '../../src/server/payments/settle.ts';
import { cancelPerformance, refundTickets, sendRefunds } from '../../src/server/refunds.ts';
import { movePerformance, setBlocked } from '../../src/server/performances.ts';
import { Refusal } from '../../src/server/refusal.ts';
import { auditDatabase, CLEAN, openWorld } from './world.ts';

const world = await openWorld(16);
const { pool, owner, bank, cashier, admin, doorkeeper } = world;
const seed = Number(process.env.CHAOS_SEED ?? randomInt(1, 2 ** 31 - 1));

test(`600 random actions and more by 24 people at once (CHAOS_SEED=${seed})`, async () => {
  let s = seed;
  const random = () => {
    s = (s * 48271) % 2147483647;
    return s / 2147483647;
  };
  const pick = <T>(list: T[]): T | undefined => list[Math.floor(random() * list.length)];
  const performances = await Promise.all([1, 2, 3].map(() => world.performance()));
  const orders: string[] = [];
  const payments: { id: string; amount: number }[] = [];
  const done: Record<string, number> = {};

  const seats = () => {
    const from = 235 + Math.floor(random() * 10);
    return Array.from({ length: 1 + Math.floor(random() * 3) }, (_, i) => from + i).filter((n) => n <= 246);
  };
  const actions: Record<string, () => Promise<unknown>> = {
    hold: async () => orders.push((await world.hold(pick(performances) as string, seats())).orderId),
    pay: async () => {
      const order = pick(orders);
      if (!order) return;
      const id = await world.payAtBank(order, pick(['approve_silent', 'approve_silent', 'decline']) as 'decline');
      const { rows } = await owner.query(`select amount_minor from payment where id = $1`, [id]);
      payments.push({ id, amount: rows[0].amount_minor });
    },
    webhook: async () => {
      const p = pick(payments);
      if (!p) return;
      const report = await bank.getPayment(p.id);
      if (report.status !== 'open') await settlePayment(pool, { ...report, status: report.status }, 'bank');
    },
    age: async () => {
      const order = pick(orders);
      if (order)
        await owner.query(
          `with o as (update sale_order set hold_until = now() where id = $1 and status = 'held' and hold_until > now() returning id)
           update claim set during = tstzrange(lower(during), greatest(lower(during), now())) where kind = 'hold' and order_id in (select id from o)`,
          [order],
        );
    },
    giveUp: async () => {
      const order = pick(orders);
      if (order) await giveUpHold(pool, order);
    },
    counter: async () => {
      const performanceId = pick(performances) as string;
      const seatIds = seats();
      const { rows } = await owner.query(`select sum(price_minor)::int as total from house_seat join zone_price using (performance_id, zone) where performance_id = $1 and seat_id = any($2)`, [performanceId, seatIds]);
      orders.push((await sellAtCounter(pool, { performanceId, seatIds, method: 'cash', expectedTotalMinor: rows[0].total, staff: cashier })).orderId);
    },
    refund: async () => {
      const orderId = pick(orders);
      const { rows } = await owner.query(`select id from ticket where order_id = $1 limit 1`, [orderId]);
      if (rows[0]) await refundTickets(pool, { orderId: orderId as string, ticketIds: [rows[0].id], by: { kind: 'staff', ...cashier } });
    },
    block: () => setBlocked(pool, pick(performances) as string, [240], random() < 0.5, '', admin),
    scan: async () => {
      const performanceId = pick(performances) as string;
      const { rows } = await owner.query(`select id from ticket where performance_id = $1 order by random() limit 1`, [performanceId]);
      const now = new Date().toISOString();
      if (rows[0]) await recordScans(pool, { deviceId: randomUUID(), deviceName: 'P', sentAt: now, scans: [{ id: randomUUID(), ticketId: rows[0].id, performanceId, scannedAt: now, letIn: random() < 0.3 }] }, doorkeeper);
    },
    jobs: async () => {
      await owner.query(`update payment set next_check_at = now() where status = 'pending'`);
      await checkSilentPayments(pool, bank);
      await sendRefunds(pool, bank);
    },
    move: async () => {
      const at = new Date(Date.now() + (400 + Math.floor(random() * 5_000)) * 86_400_000);
      await movePerformance(pool, performances[1] as string, at, 'chaos', admin);
    },
    // Only for orders made before a move. The others are refused, and that is counted as well.
    buyerReturn: async () => {
      const orderId = pick(orders);
      const { rows } = await owner.query(`select id from ticket where order_id = $1 and status = 'valid'`, [orderId]);
      if (rows.length) await refundTickets(pool, { orderId: orderId as string, ticketIds: rows.map((r) => r.id), by: { kind: 'buyer' } });
      else throw new Refusal('invalid', 'nothing to return');
    },
    // Once, near the end: a cancelled performance would take a third of the seats out of play.
    cancel: async () => {
      if (left > 150) throw new Refusal('invalid', 'too early');
      await cancelPerformance(pool, performances[0] as string, 'chaos', admin);
    },
  };
  const names = ['hold', 'hold', 'hold', 'hold', 'pay', 'pay', 'pay', 'webhook', 'webhook', 'webhook', 'age', 'giveUp', 'counter', 'refund', 'block', 'scan', 'scan', 'jobs', 'cancel', 'cancel', 'move', 'buyerReturn', 'buyerReturn'];

  // Refusals are normal here, so the storm goes on until each kind of action has also succeeded this often.
  // Otherwise a mistake in this file could turn most of it into refusals and still pass.
  const least = { hold: 20, pay: 20, webhook: 20, age: 5, giveUp: 5, counter: 5, refund: 5, block: 3, scan: 10, jobs: 5, cancel: 1, move: 3, buyerReturn: 2 };
  const missing = () => Object.entries(least).flatMap(([name, n]) => ((done[name] ?? 0) < n ? [name] : []));

  const surprises: unknown[] = [];
  let left = 600;
  await Promise.all(
    Array.from({ length: 24 }, async () => {
      while (left-- > 0 || (missing().length > 0 && left > -3_000)) {
        // New orders are needed for most of the others, so holds and payments never stop.
        const name = pick(left > 0 ? names : [...missing(), 'hold', 'pay', 'webhook', 'age']) as string;
        try {
          await actions[name]?.();
          done[name] = (done[name] ?? 0) + 1;
        } catch (error) {
          if (!(error instanceof Refusal)) surprises.push([name, error]);
        }
      }
    }),
  );
  expect(surprises).toEqual([]);
  expect(await auditDatabase(owner)).toEqual(CLEAN);
  expect(missing(), JSON.stringify(done)).toEqual([]);

  // When the dust settles, the bank's books and ours say the same.
  await owner.query(`update payment set next_check_at = now(), checks = 0 where status = 'pending'`);
  await runJobs(pool, bank);
  for (let i = 0; i < 20; i++) {
    await owner.query(`update refund set next_attempt_at = now() where status in ('requested', 'sent')`);
    await owner.query(`update payment set next_check_at = now() where status = 'pending'`);
    await checkSilentPayments(pool, bank);
    await sendRefunds(pool, bank);
  }
  const { rows } = await owner.query(`
    select count(*)::int as payments,
           count(*) filter (where c.status = 'paid' and p.status <> 'succeeded')::int as paid_but_unknown,
           count(*) filter (where c.amount_minor - coalesce(b.back, 0) <> coalesce(t.value, 0) and c.status = 'paid')::int as differs
      from fakebank.checkout c join payment p on p.id = c.payment_id
      left join lateral (select sum(amount_minor) as back from fakebank.refund where checkout_id = c.id) b on true
      left join lateral (select sum(price_minor) as value from ticket where payment_id = p.id and status = 'valid') t on true`);
  expect(rows[0]).toMatchObject({ paid_but_unknown: 0, differs: 0 });
  expect(rows[0].payments).toBeGreaterThan(5);
}, 90_000);
