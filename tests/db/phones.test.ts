/* The code that runs on door phones, with a pretend IndexedDB, against the real server functions and database. */
import { randomUUID } from 'node:crypto';
import { IDBFactory } from 'fake-indexeddb';
import { expect, test } from 'vitest';
import { check, insideCount, type Shown } from '../../src/client/door/gate.ts';
import { Link } from '../../src/client/door/link.ts';
import { type SavedList, Store } from '../../src/client/door/store.ts';
import { importPrivateKey, signTicket } from '../../src/lib/ticket-code.ts';
import { sellAtCounter } from '../../src/server/counter.ts';
import { doorList, listConflicts, recordScans, ScanBatch } from '../../src/server/door.ts';
import { movePerformance } from '../../src/server/performances.ts';
import { cancelPerformance, refundTickets } from '../../src/server/refunds.ts';
import { openWorld } from './world.ts';

const { pool, owner, doorkeeper, cashier, performance: newPerformance } = await openWorld(8);

const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const signing = await importPrivateKey(await crypto.subtle.exportKey('jwk', pair.privateKey));
const keys = { 1: await crypto.subtle.exportKey('jwk', pair.publicKey) };

const newer = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);

type Network = 'good' | 'none' | 'answer lost' | 'logged out' | 'broken server';

async function phone(name: string) {
  const store = await Store.open(new IDBFactory());
  const device = { id: randomUUID(), name };
  const net = { state: 'good' as Network, requests: 0, keys: keys as Record<string, JsonWebKey>, refuses: '' };
  const link = new Link(store, () => device, undefined, async (url, init) => {
    net.requests++;
    if (net.state === 'none') throw new TypeError('no network');
    if (net.state === 'logged out') return Response.json({}, { status: 401 });
    if (net.state === 'broken server') return new Response('', { status: 500 });
    const at = new URL(String(url), 'http://theatre.test');
    let body: unknown;
    if (at.pathname === '/api/door/list') body = { ...(await doorList(pool, at.searchParams.get('performance') as string)), keys: net.keys };
    else if (net.refuses && String(init?.body).includes(net.refuses)) return Response.json({ error: 'invalid scans' }, { status: 400 });
    else body = { answers: await recordScans(pool, ScanBatch.parse(JSON.parse(String(init?.body))), doorkeeper) };
    if (net.state === 'answer lost') throw new TypeError('connection reset');
    return Response.json(body);
  });
  let list: SavedList;
  return {
    store,
    link,
    net,
    fetchList: async (performance: string) => {
      list = (await link.refreshList(performance)) as SavedList;
      return list;
    },
    inside: () => insideCount(store, list),
    scan: (shown: Shown) => check({ store, refresh: async () => (list = (await link.refreshList(list.performanceId)) ?? list) && (net.state === 'good' ? list : undefined), ask: link.ask, now: () => new Date(), time: (iso) => iso.slice(11, 16) }, list, shown),
  };
}

async function sold(seatIds = [246, 245]) {
  const performance = await newPerformance();
  const { orderId } = await sellAtCounter(pool, { performanceId: performance, seatIds, method: 'cash', expectedTotalMinor: 1200 * seatIds.length, staff: cashier });
  const { rows } = await owner.query(`select t.id, t.number, s.number as seat from ticket t join seat s on s.id = t.seat_id where order_id = $1 order by seat_id desc`, [orderId]);
  const tickets = await Promise.all(
    rows.map(async (t) => ({ id: t.id as string, number: t.number as string, code: await signTicket(signing, 1, { ticketId: t.id, performanceId: performance, seat: `Circle CC${t.seat}` }) })),
  );
  return { performance, orderId, tickets: tickets as [(typeof tickets)[0], ...typeof tickets] };
}

test('online: in once, by code or by number, then stopped here and on another phone', async () => {
  const { performance, tickets } = await sold();
  const [left, right] = [await phone('Left'), await phone('Right')];
  await left.fetchList(performance);
  await right.fetchList(performance);
  expect(await left.scan({ code: tickets[0].code })).toMatchObject({ letIn: true, checked: 'server' });
  expect(await left.scan({ code: tickets[0].code })).toMatchObject({ letIn: false, title: 'Already used' });
  expect(await right.scan({ number: tickets[0].number.toLowerCase().replace('-', ' ') })).toMatchObject({ letIn: false, title: 'Already used', detail: expect.stringContaining('Left') });
  expect(await right.scan({ number: 'ZZZZ-ZZZZ' })).toMatchObject({ letIn: false, title: 'Number not found' });
  expect(await left.inside()).toBe(1);
});

test('offline on two phones: both let the guest in, both send it later, and the report names both', async () => {
  const { performance, tickets } = await sold();
  const [left, right] = [await phone('Left'), await phone('Right')];
  for (const p of [left, right]) {
    await p.fetchList(performance);
    p.net.state = 'none';
    expect(await p.scan({ code: tickets[0].code })).toMatchObject({ letIn: true, checked: 'phone' });
    expect(await p.scan({ code: tickets[0].code })).toMatchObject({ letIn: false, title: 'Already used' });
    await p.link.sync();
    expect(await p.store.waiting()).toHaveLength(1);
  }
  expect(await listConflicts(pool, performance)).toEqual([]);
  for (const p of [left, right]) {
    p.net.state = 'good';
    await p.link.sync();
    await p.link.sync();
    expect(await p.store.waiting()).toHaveLength(0);
  }
  const conflicts = await listConflicts(pool, performance);
  expect(conflicts).toHaveLength(1);
  expect(conflicts[0]?.scans.map((s) => [s.device, s.offline, s.result])).toEqual([['Left', true, 'admitted'], ['Right', true, 'already_used']]);
  expect((await right.store.scansOf(tickets[0].id))[0]?.answer).toMatchObject({ result: 'already_used', first: { device: 'Left' } });
});

test('after one failure the next guests are not made to wait for the network', async () => {
  const { performance, tickets } = await sold([246, 245, 244]);
  const p = await phone('Left');
  await p.fetchList(performance);
  p.net.state = 'none';
  const before = p.net.requests;
  for (const t of tickets) expect(await p.scan({ code: t.code })).toMatchObject({ letIn: true });
  expect(p.net.requests - before).toBe(1);
});

test('the server said yes and the answer was lost: one admission, no conflict', async () => {
  const { performance, tickets } = await sold();
  const p = await phone('Left');
  await p.fetchList(performance);
  p.net.state = 'answer lost';
  expect(await p.scan({ code: tickets[0].code })).toMatchObject({ letIn: true, checked: 'phone' });
  p.net.state = 'good';
  await p.link.sync();
  expect(await listConflicts(pool, performance)).toEqual([]);
  const { rows } = await owner.query(`select result from door_scan where ticket_id = $1`, [tickets[0].id]);
  expect(rows).toEqual([{ result: 'admitted' }]);
});

test('a phone that died between asking and showing the answer lets the same guest in, not a second one', async () => {
  const { performance, tickets } = await sold();
  const p = await phone('Left');
  const list = await p.fetchList(performance);
  const dead = { store: p.store, refresh: async () => undefined, now: () => new Date(), time: String, ask: async (scan: Parameters<typeof p.link.ask>[0]) => { await p.link.ask(scan); throw new Error('battery'); } };
  await expect(check(dead, list, { code: tickets[0].code })).rejects.toThrow('battery');
  await p.fetchList(performance); // the list now says that the ticket has been used
  expect(await p.scan({ code: tickets[0].code })).toMatchObject({ letIn: true, checked: 'server' });
  expect(await p.scan({ code: tickets[0].code })).toMatchObject({ letIn: false, title: 'Already used' });
});

test('stopped without asking anyone: refunded, another evening, cancelled, forged, changed', async () => {
  const [a, b] = [await sold(), await sold()];
  await refundTickets(pool, { orderId: a.orderId, ticketIds: [a.tickets[0].id], by: { kind: 'staff', ...cashier } });
  const p = await phone('Left');
  await p.fetchList(b.performance);
  await p.fetchList(a.performance);
  p.net.state = 'none';
  expect(await p.scan({ code: a.tickets[0].code })).toMatchObject({ letIn: false, title: 'Refunded ticket' });
  expect(await p.scan({ code: b.tickets[0].code })).toMatchObject({ letIn: false, title: 'Another performance' });
  const other = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const forged = await signTicket(other.privateKey, 1, { ticketId: randomUUID(), performanceId: a.performance, seat: 'Stalls A1' });
  const code = a.tickets[0].code;
  const changed = `${code.slice(0, 40)}${code[40] === 'A' ? 'B' : 'A'}${code.slice(41)}`;
  for (const bad of [forged, changed, 'https://example.com/', ''])
    expect(await p.scan({ code: bad })).toMatchObject({ letIn: false, title: 'Not our ticket' });
  expect(await p.store.waiting()).toHaveLength(0);

  await cancelPerformance(pool, b.performance, '', { id: cashier.id, login: 'admin' });
  p.net.state = 'good';
  await p.fetchList(b.performance);
  expect(await p.scan({ code: b.tickets[0].code })).toMatchObject({ letIn: false, title: 'Performance cancelled' });
});

test('what offline checking cannot know: a refund after the list was fetched is reported afterwards', async () => {
  const { performance, orderId, tickets } = await sold();
  const p = await phone('Left');
  await p.fetchList(performance);
  p.net.state = 'none';
  await refundTickets(pool, { orderId, ticketIds: [tickets[0].id], by: { kind: 'staff', ...cashier } });
  expect(await p.scan({ code: tickets[0].code })).toMatchObject({ letIn: true, checked: 'phone' });
  p.net.state = 'good';
  await p.link.sync();
  expect(await listConflicts(pool, performance)).toMatchObject([{ status: 'void', scans: [{ result: 'void_ticket', offline: true }] }]);
});

test('sold after the list was fetched: the signature is enough, and the person at the door is told', async () => {
  const p = await phone('Left');
  const performance = await newPerformance();
  await p.fetchList(performance);
  p.net.state = 'none';
  const { orderId } = await sellAtCounter(pool, { performanceId: performance, seatIds: [246], method: 'cash', expectedTotalMinor: 1200, staff: cashier });
  const { rows } = await owner.query(`select id from ticket where order_id = $1`, [orderId]);
  const code = await signTicket(signing, 1, { ticketId: rows[0].id, performanceId: performance, seat: 'Circle CC1' });
  expect(await p.scan({ code })).toMatchObject({ letIn: true, note: expect.stringContaining('Sold after') });
});

test('logged out or a broken server: checking goes on and nothing in the queue is lost', async () => {
  const { performance, tickets } = await sold([246, 245]);
  for (const [i, state] of (['logged out', 'broken server'] as const).entries()) {
    const p = await phone(state);
    await p.fetchList(performance);
    p.net.state = state;
    expect(await p.scan({ code: tickets[i]?.code as string })).toMatchObject({ letIn: true, checked: 'phone' });
    await p.link.sync();
    expect(p.link.state).toBe(state === 'logged out' ? 'login' : 'offline');
    expect(await p.store.waiting()).toHaveLength(1);
    p.net.state = 'good';
    await p.link.sync();
    expect(await p.store.waiting()).toHaveLength(0);
  }
  expect(await listConflicts(pool, performance)).toEqual([]);
});

test('a new signing key: a phone with an old list fetches it again, and without a connection it says so', async () => {
  const { performance, tickets } = await sold([246, 245, 244]);
  const p = await phone('Left');
  await p.fetchList(performance);
  const both = { ...keys, 2: await crypto.subtle.exportKey('jwk', newer.publicKey) };
  const sign = (i: number, key = 2) => signTicket(newer.privateKey, key, { ticketId: tickets[i]?.id as string, performanceId: performance, seat: 'Circle CC20' });
  p.net.keys = both;
  p.net.state = 'none';
  expect(await p.scan({ code: await sign(0) })).toMatchObject({ letIn: false, title: 'This phone’s list is too old' });
  p.net.state = 'good';
  expect(await p.scan({ code: await sign(0) })).toMatchObject({ letIn: true });
  // The key is in the saved list now, so the next one needs no connection. The old key still works.
  p.net.state = 'none';
  expect(await p.scan({ code: await sign(1) })).toMatchObject({ letIn: true });
  expect(await p.scan({ code: tickets[2]?.code as string })).toMatchObject({ letIn: true });
  p.net.state = 'good';
  expect(await p.scan({ code: await sign(0, 77) })).toMatchObject({ letIn: false, title: 'Not our ticket' });
});

test('one scan that the server does not accept stays behind and does not hold up the others', async () => {
  const { performance, tickets } = await sold([246, 245, 244]);
  const p = await phone('Left');
  await p.fetchList(performance);
  p.net.state = 'none';
  for (const t of tickets) await p.scan({ code: t.code });
  p.net.state = 'good';
  p.net.refuses = tickets[1]?.id as string;
  await p.link.sync();
  expect((await p.store.waiting()).map((s) => s.ticketId)).toEqual([tickets[1]?.id]);
  expect(p.link.refused.size).toBe(1);
  const { rows } = await owner.query(`select ticket_id from door_scan where performance_id = $1`, [performance]);
  expect(rows.map((r) => r.ticket_id).sort()).toEqual([tickets[0].id, tickets[2]?.id].sort());
});

test('moved after the doors had opened: the phone forgets who was inside that evening', async () => {
  const { performance, tickets } = await sold();
  const p = await phone('Left');
  await p.fetchList(performance);
  expect(await p.scan({ code: tickets[0].code })).toMatchObject({ letIn: true });
  expect(await p.inside()).toBe(1);
  await movePerformance(pool, performance, new Date(Date.now() + 300 * 86_400_000), '', { id: cashier.id, login: 'admin' });
  await p.fetchList(performance);
  expect(await p.inside()).toBe(0);
  expect(await p.scan({ code: tickets[0].code })).toMatchObject({ letIn: true, checked: 'server' });
  expect(await p.scan({ code: tickets[0].code })).toMatchObject({ letIn: false, title: 'Already used' });
});
