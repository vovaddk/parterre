import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { sellAtCounter } from '../../src/server/counter.ts';
import { doorList, listConflicts, recordScans, ScanBatch } from '../../src/server/door.ts';
import { refundTickets } from '../../src/server/refunds.ts';
import { openWorld } from './world.ts';

const world = await openWorld(12);
const { pool, owner, doorkeeper, cashier } = world;

const phone = (deviceName: string) => {
  const deviceId = randomUUID();
  return {
    scan: (performanceId: string, ticketId: string, letIn: boolean, id: string = randomUUID(), clock = 0) => {
      const at = new Date(Date.now() + clock).toISOString();
      return recordScans(pool, { deviceId, deviceName, sentAt: at, scans: [{ id, ticketId, performanceId, scannedAt: at, letIn }] }, doorkeeper);
    },
  };
};
async function ticket() {
  const performance = await world.performance();
  const { orderId } = await sellAtCounter(pool, { performanceId: performance, seatIds: [246], method: 'cash', expectedTotalMinor: 1200, buyerName: 'Hester Quill', staff: cashier });
  const { rows } = await owner.query(`select id from ticket where order_id = $1`, [orderId]);
  return { performance, orderId, id: rows[0].id as string };
}

describe('online', () => {
  test('ten phones ask about one ticket at once: one may let the guest in, and nothing is a conflict', async () => {
    const t = await ticket();
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => phone(`Phone ${i}`).scan(t.performance, t.id, false)));
    expect(answers.flat().filter((a) => a.result === 'admitted')).toHaveLength(1);
    expect(await listConflicts(pool, t.performance)).toEqual([]);
  });

  test('a refunded ticket, a ticket for another evening and an unknown one', async () => {
    const [t, other] = [await ticket(), await ticket()];
    await refundTickets(pool, { orderId: t.orderId, ticketIds: [t.id], by: { kind: 'staff', ...cashier } });
    const left = phone('Left');
    expect(await left.scan(t.performance, t.id, false)).toMatchObject([{ result: 'void_ticket' }]);
    expect(await left.scan(t.performance, other.id, false)).toMatchObject([{ result: 'unknown_ticket' }]);
    expect(await left.scan(t.performance, randomUUID(), false)).toMatchObject([{ result: 'unknown_ticket' }]);
    expect(await listConflicts(pool)).toEqual([]);
  });
});

describe('offline', () => {
  test('two phones let the same ticket in: reported with both phones', async () => {
    const t = await ticket();
    expect(await phone('Left door').scan(t.performance, t.id, true)).toMatchObject([{ result: 'admitted' }]);
    expect(await phone('Right door').scan(t.performance, t.id, true, randomUUID(), 3_600_000)).toMatchObject([
      { result: 'already_used', first: { device: 'Left door', seat: 'Circle CC20' } },
    ]);
    const [conflict, ...rest] = await listConflicts(pool, t.performance);
    expect(rest).toEqual([]);
    expect(conflict?.scans.map((s) => [s.device, s.result])).toEqual([['Left door', 'admitted'], ['Right door', 'already_used']]);
    // The second phone's clock was an hour fast, and the report says so.
    expect(Math.abs((conflict?.scans[1]?.skew_ms ?? 0) - 3_600_000)).toBeLessThan(5_000);
  });

  test('the same upload many times is one scan', async () => {
    const t = await ticket();
    const left = phone('Left');
    const id = randomUUID();
    const answers = await Promise.all(Array.from({ length: 8 }, () => left.scan(t.performance, t.id, true, id)));
    expect(answers.flat().every((a) => a.result === 'admitted')).toBe(true);
    expect(await listConflicts(pool, t.performance)).toEqual([]);
  });

  test('refunded after the phone went offline: a conflict', async () => {
    const t = await ticket();
    await refundTickets(pool, { orderId: t.orderId, ticketIds: [t.id], by: { kind: 'staff', ...cashier } });
    expect(await phone('Left').scan(t.performance, t.id, true)).toMatchObject([{ result: 'void_ticket' }]);
    expect(await listConflicts(pool, t.performance)).toMatchObject([{ status: 'void', scans: [{ result: 'void_ticket' }] }]);
  });

  test('the server said no, the answer was lost, the phone said yes: a conflict, not silence', async () => {
    const t = await ticket();
    await phone('Left').scan(t.performance, t.id, false);
    const right = phone('Right');
    const id = randomUUID();
    await right.scan(t.performance, t.id, false, id);
    expect(await listConflicts(pool, t.performance)).toEqual([]);
    await right.scan(t.performance, t.id, true, id);
    expect(await listConflicts(pool, t.performance)).toHaveLength(1);
  });

  test("another phone cannot reuse a scan's id", async () => {
    const [t, id] = [await ticket(), randomUUID()];
    await phone('Left').scan(t.performance, t.id, true, id);
    expect(await phone('Right').scan(t.performance, t.id, true, id)).toMatchObject([{ result: 'unknown_ticket' }]);
  });
});

test('a phone without a real name is turned away before anything is recorded', () => {
  const at = new Date().toISOString();
  const batch = { deviceId: randomUUID(), sentAt: at, scans: [{ id: randomUUID(), ticketId: randomUUID(), performanceId: randomUUID(), scannedAt: at, letIn: true }] };
  expect(ScanBatch.safeParse({ ...batch, deviceName: 'Main doors' }).success).toBe(true);
  for (const deviceName of ['', '   ', 'a\0b']) expect(ScanBatch.safeParse({ ...batch, deviceName }).success).toBe(false);
});

test('the list for the phone holds seats and numbers, and no names', async () => {
  const t = await ticket();
  const list = await doorList(pool, t.performance);
  expect(list?.tickets).toEqual([[t.id, expect.stringMatching(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/), 'Circle CC20', 1, null]]);
  expect(JSON.stringify(list)).not.toContain('Hester');
});
