import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { sellAtCounter } from '../../src/server/counter.ts';
import { doorList, listConflicts, recordScans } from '../../src/server/door.ts';
import { settlePayment } from '../../src/server/payments/settle.ts';
import { movePerformance, setBlocked, setPrices } from '../../src/server/performances.ts';
import { orderTickets } from '../../src/server/orders.ts';
import { owedAtCounter } from '../../src/server/ledger.ts';
import { cancelPerformance, handBack, refundTickets, sendRefunds } from '../../src/server/refunds.ts';
import { auditDatabase, CLEAN, openWorld } from './world.ts';

const world = await openWorld(12);
const { pool, owner, bank, cashier, admin } = world;
const byCashier = { kind: 'staff', ...cashier } as const;

async function paidOrder(performance: string, seats: number[]) {
  const { orderId } = await world.hold(performance, seats);
  const paymentId = await world.payAtBank(orderId);
  const { rows } = await owner.query(`select total_minor from sale_order where id = $1`, [orderId]);
  await settlePayment(pool, { paymentId, status: 'succeeded', amountMinor: rows[0].total_minor, currency: 'GBP' }, 'bank');
  const tickets = await owner.query(`select id from ticket where order_id = $1 order by seat_id`, [orderId]);
  return { orderId, paymentId, ticketIds: tickets.rows.map((r) => r.id as string) };
}
const counter = (performanceId: string, seatIds: number[], total: number) =>
  sellAtCounter(pool, { performanceId, seatIds, method: 'cash', expectedTotalMinor: total, staff: cashier });
const price = async (performance: string, seat: number): Promise<number> =>
  (await owner.query(`select price_minor from house_seat join zone_price using (performance_id, zone) where performance_id = $1 and seat_id = $2`, [performance, seat])).rows[0].price_minor;
const scan = async (performanceId: string, ticketId: string, { letIn = false, minutesAgo = 0 } = {}) => {
  const sentAt = new Date().toISOString();
  const scannedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const [answer] = await recordScans(pool, { deviceId: randomUUID(), deviceName: 'Left', sentAt, scans: [{ id: randomUUID(), ticketId, performanceId, scannedAt, letIn }] }, world.doorkeeper);
  return answer?.result;
};
const count = async (sql: string, params: unknown[]) => (await owner.query(sql, params)).rowCount;

describe('refund at the counter', () => {
  test('one ticket of three: its seat is free, the other two stay sold', async () => {
    const performance = await world.performance();
    const o = await paidOrder(performance, [241, 242, 243]);
    expect(await refundTickets(pool, { orderId: o.orderId, ticketIds: [o.ticketIds[1] as string], by: byCashier })).toBe(1200);
    await world.hold(performance, [242]);
    await expect(world.hold(performance, [241])).rejects.toMatchObject({ code: 'seats_taken' });
    await sendRefunds(pool, bank);
    const { rows } = await owner.query(`select status, amount_minor from refund where payment_id = $1`, [o.paymentId]);
    expect(rows).toEqual([{ status: 'succeeded', amount_minor: 1200 }]);
  });

  test('ten cashiers refund the same ticket: the money goes back once', async () => {
    const o = await paidOrder(await world.performance(), [246]);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => refundTickets(pool, { orderId: o.orderId, ticketIds: o.ticketIds, by: byCashier })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await count(`select 1 from refund where payment_id = $1`, [o.paymentId])).toBe(1);
    const { rows } = await owner.query(`select status from sale_order where id = $1`, [o.orderId]);
    expect(rows[0].status).toBe('refunded');
  });

  test('cash is handed over at once, so the refund is already done', async () => {
    const performance = await world.performance();
    const { orderId } = await counter(performance, [246], 1200);
    const t = await owner.query(`select id from ticket where order_id = $1`, [orderId]);
    await refundTickets(pool, { orderId, ticketIds: [t.rows[0].id], by: byCashier });
    const { rows } = await owner.query(`select r.status from refund r join payment p on p.id = r.payment_id where p.order_id = $1`, [orderId]);
    expect(rows).toEqual([{ status: 'succeeded' }]);
  });

  test('a ticket from another order is refused', async () => {
    const performance = await world.performance();
    const [a, b] = [await paidOrder(performance, [1]), await paidOrder(performance, [2])];
    await expect(refundTickets(pool, { orderId: a.orderId, ticketIds: b.ticketIds, by: byCashier })).rejects.toMatchObject({ code: 'not_found' });
  });

  test('a ticket used at the door, or a performance that has begun', async () => {
    const performance = await world.performance();
    const o = await paidOrder(performance, [1, 2]);
    const now = new Date().toISOString();
    await recordScans(pool, { deviceId: randomUUID(), deviceName: 'Left', sentAt: now, scans: [{ id: randomUUID(), ticketId: o.ticketIds[0] as string, performanceId: performance, scannedAt: now, letIn: false }] }, world.doorkeeper);
    await expect(refundTickets(pool, { orderId: o.orderId, ticketIds: o.ticketIds, by: byCashier })).rejects.toMatchObject({ code: 'not_allowed' });
    await owner.query(`update performance set starts_at = now() where id = $1`, [performance]);
    await expect(refundTickets(pool, { orderId: o.orderId, ticketIds: [o.ticketIds[1] as string], by: byCashier })).rejects.toMatchObject({ code: 'not_allowed' });
  });

  test('a cashier who saw an old price is stopped before taking money', async () => {
    const performance = await world.performance();
    await setPrices(pool, performance, { D: 1500 }, admin);
    await expect(counter(performance, [246], 1200)).rejects.toMatchObject({ code: 'invalid' });
  });
});

describe('moving', () => {
  test('tickets stay valid; earlier buyers may refund online, later ones may not', async () => {
    const performance = await world.performance();
    const before = await paidOrder(performance, [1]);
    const byBuyer = { orderId: before.orderId, ticketIds: before.ticketIds, by: { kind: 'buyer' } } as const;
    await expect(refundTickets(pool, byBuyer)).rejects.toMatchObject({ code: 'not_allowed' });

    await movePerformance(pool, performance, new Date(Date.now() + 200 * 86_400_000), 'The band is ill', admin);
    expect(await count(`select 1 from ticket where order_id = $1 and status = 'valid'`, [before.orderId])).toBe(1);
    const after = await paidOrder(performance, [2]);
    await expect(refundTickets(pool, { orderId: after.orderId, ticketIds: after.ticketIds, by: { kind: 'buyer' } })).rejects.toMatchObject({ code: 'not_allowed' });
    expect(await refundTickets(pool, byBuyer)).toBe(2900);
    await world.hold(performance, [1]);
  });

  test('moved after the doors had opened: those inside come again, and may also return their tickets', async () => {
    const performance = await world.performance();
    const o = await paidOrder(performance, [1, 2]);
    const [first, second] = o.ticketIds as [string, string];
    expect(await scan(performance, first)).toBe('admitted');
    expect(await scan(performance, first)).toBe('already_used');
    await movePerformance(pool, performance, new Date(Date.now() + 260 * 86_400_000), 'The lights failed', admin);
    expect((await orderTickets(pool, o.orderId)).map((t) => t.used)).toEqual([false, false]);
    expect((await doorList(pool, performance))?.tickets.map((t) => t[4])).toEqual([null, null]);

    // A phone that had no connection that evening sends its scan only now.
    expect(await scan(performance, second, { letIn: true, minutesAgo: 30 })).toBe('admitted');
    expect((await orderTickets(pool, o.orderId)).map((t) => t.used)).toEqual([false, false]);

    expect(await scan(performance, second)).toBe('admitted');
    expect(await scan(performance, second)).toBe('already_used');
    expect(await listConflicts(pool, performance)).toEqual([]);
    const back = { orderId: o.orderId, by: { kind: 'buyer' } } as const;
    await expect(refundTickets(pool, { ...back, ticketIds: [second] })).rejects.toMatchObject({ code: 'not_allowed' });
    expect(await refundTickets(pool, { ...back, ticketIds: [first] })).toBe(2900);
  });

  test('the hall cannot be booked twice', async () => {
    const at = (days: number, minutes = 0) => new Date(Date.UTC(2030, 0, 1 + days, 19, 30 + minutes));
    const a = await world.performance(300);
    const b = await world.performance(301);
    await movePerformance(pool, a, at(0), '', admin);
    await expect(movePerformance(pool, b, at(0, 120), '', admin)).rejects.toMatchObject({ code: 'invalid' });
    await movePerformance(pool, b, at(0, 200), '', admin);
    await cancelPerformance(pool, a, '', admin); // a cancelled performance leaves the hall free
    await movePerformance(pool, b, at(0, 5), '', admin);
  });
});

describe('cancelling', () => {
  test('every order is refunded once, holds and blocks end, the bank and the till agree', async () => {
    const performance = await world.performance();
    await paidOrder(performance, [241, 242]);
    await counter(performance, [1, 2], 5800);
    const partly = await paidOrder(performance, [243, 244]);
    await refundTickets(pool, { orderId: partly.orderId, ticketIds: [partly.ticketIds[0] as string], by: byCashier });
    const held = await world.hold(performance, [100]);
    await setBlocked(pool, performance, [101], true, 'camera', admin);

    expect(await cancelPerformance(pool, performance, 'Burst pipe', admin)).toEqual({ tickets: 5, refundedMinor: 2400 + 5800 + 1200, atCounterMinor: 5800 });
    await sendRefunds(pool, bank);
    const { rows } = await owner.query(
      `select p.provider = 'counter' as till, sum(r.amount_minor)::int as back, max(p.received_minor) as received, bool_and(r.status = 'succeeded') as done
         from payment p join sale_order o on o.id = p.order_id join refund r on r.payment_id = p.id
        where o.performance_id = $1 group by p.id`,
      [performance],
    );
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toMatchObject({ back: r.received, done: !r.till }); // the till waits for the buyer
    expect(await count(`select 1 from claim where performance_id = $1 and during @> now()`, [performance])).toBe(0);
    expect((await owner.query(`select status, release_reason from sale_order where id = $1`, [held.orderId])).rows[0]).toEqual({ status: 'released', release_reason: 'performance_cancelled' });
    await expect(world.hold(performance, [5])).rejects.toMatchObject({ code: 'sales_closed' });
    await expect(cancelPerformance(pool, performance, '', admin)).rejects.toMatchObject({ code: 'not_allowed' });
  });

  test('money paid at the counter waits until somebody says that it was handed back, and that is written down', async () => {
    const performance = await world.performance();
    const { orderId } = await counter(performance, [245, 246], 2400);
    await cancelPerformance(pool, performance, '', admin);
    await sendRefunds(pool, bank);
    const find = async () => (await owedAtCounter(pool)).filter((o) => o.order_id === orderId);
    expect(await find()).toMatchObject([{ amount_minor: 2400, method: 'cash' }]);
    const { rows } = await owner.query(`select r.id from refund r join payment p on p.id = r.payment_id where p.order_id = $1`, [orderId]);
    const refund = rows[0].id as string;
    const pressed = await Promise.allSettled(Array.from({ length: 5 }, () => handBack(pool, refund, cashier)));
    expect(pressed.filter((p) => p.status === 'fulfilled')).toHaveLength(1);
    expect(await find()).toEqual([]);
    const written = await owner.query(`select actor, after->>'status' as now from history where table_name = 'refund' and row_key = $1 order by id`, [refund]);
    expect(written.rows).toEqual([{ actor: `staff:${admin.login}`, now: 'requested' }, { actor: `staff:${cashier.login}`, now: 'succeeded' }]);
  });

  test('handing back is for counter sales only', async () => {
    const performance = await world.performance();
    const o = await paidOrder(performance, [1]);
    await cancelPerformance(pool, performance, '', admin);
    const { rows } = await owner.query(`select id from refund where payment_id = $1`, [o.paymentId]);
    await expect(handBack(pool, rows[0].id, cashier)).rejects.toMatchObject({ code: 'not_allowed' });
  });

  test('counter refunds that wait do not keep the bank’s refunds from being sent', async () => {
    const performance = await world.performance();
    for (let seat = 1; seat <= 25; seat++) await counter(performance, [seat], await price(performance, seat));
    const online = await Promise.all([239, 240, 241, 242, 243, 244, 245, 246].map((seat) => paidOrder(performance, [seat])));
    await cancelPerformance(pool, performance, '', admin);
    await sendRefunds(pool, bank);
    const { rows } = await owner.query(`select status, count(*)::int as n from refund where payment_id = any($1) group by status`, [online.map((o) => o.paymentId)]);
    expect(rows).toEqual([{ status: 'succeeded', n: 8 }]);
  });

  test('cancelling while the doors are scanning: nobody waits for anybody in a circle', async () => {
    for (let round = 0; round < 6; round++) {
      const performance = await world.performance();
      const o = await paidOrder(performance, [241, 242, 243, 244, 245, 246]);
      const scans = o.ticketIds.map((t) => scan(performance, t));
      scans.splice(3, 0, cancelPerformance(pool, performance, 'Smoke', admin).then(() => undefined));
      const results = await Promise.all(scans);
      expect(results.filter((r) => r === 'admitted' || r === 'void_ticket')).toHaveLength(6);
    }
  });

  test('a scan waits for the performance before it takes the ticket, as cancelling does', async () => {
    const performance = await world.performance();
    const o = await paidOrder(performance, [1]);
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query(`select 1 from performance where id = $1 for update`, [performance]); // cancelling begins like this
      const waiting = scan(performance, o.ticketIds[0] as string);
      const blocked = `select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
      while ((await count(blocked, [])) === 0) await new Promise((r) => setTimeout(r, 10));
      // Only a scan that already holds the ticket could make this fail, and then both would wait for ever.
      await c.query(`select 1 from ticket where performance_id = $1 for update nowait`, [performance]);
      await c.query('commit');
      expect(await waiting).toBe('admitted');
    } finally {
      await c.query('rollback');
      c.release();
    }
  });

  test('cancelling while people are paying: no money stays unexplained', async () => {
    const performance = await world.performance();
    const orders = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const { orderId } = await world.hold(performance, [230 + i]);
        const { rows } = await owner.query(`select total_minor from sale_order where id = $1`, [orderId]);
        return { paymentId: await world.payAtBank(orderId), amount: rows[0].total_minor };
      }),
    );
    const pay = orders.map((o) => settlePayment(pool, { paymentId: o.paymentId, status: 'succeeded', amountMinor: o.amount, currency: 'GBP' }, 'bank'));
    pay.splice(6, 0, cancelPerformance(pool, performance, 'Fog', admin).then(() => 'already_recorded' as const));
    await Promise.all(pay);
    expect(await count(`select 1 from ticket where performance_id = $1 and status = 'valid'`, [performance])).toBe(0);
    const { rows } = await owner.query(
      `select sum(r.amount_minor)::int as back from refund r join payment p on p.id = r.payment_id join sale_order o on o.id = p.order_id where o.performance_id = $1`,
      [performance],
    );
    expect(rows[0].back).toBe(orders.reduce((s, o) => s + o.amount, 0));
  });
});

describe('seats off sale and prices', () => {
  test('a blocked seat cannot be bought, and a sold seat cannot be blocked', async () => {
    const performance = await world.performance();
    expect(await setBlocked(pool, performance, [1, 2], true, 'sound desk', admin)).toBe(2);
    await expect(world.hold(performance, [1])).rejects.toMatchObject({ code: 'seats_taken' });
    await world.hold(performance, [3]);
    await expect(setBlocked(pool, performance, [3, 4], true, '', admin)).rejects.toMatchObject({ code: 'seats_taken', seatIds: [3] });
    await world.hold(performance, [4]);
    expect(await setBlocked(pool, performance, [1], false, '', admin)).toBe(1);
    await world.hold(performance, [1]);
  });

  test('a running hold keeps the price it was shown', async () => {
    const performance = await world.performance();
    const { orderId } = await world.hold(performance, [246]);
    await setPrices(pool, performance, { D: 9900 }, admin);
    const paymentId = await world.payAtBank(orderId);
    expect(await settlePayment(pool, { paymentId, status: 'succeeded', amountMinor: 1200, currency: 'GBP' }, 'bank')).toBe('tickets_issued');
  });
});

test('after everything above the books balance', async () => {
  expect(await auditDatabase(owner)).toEqual(CLEAN);
});
