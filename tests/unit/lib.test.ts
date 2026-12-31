import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { readableCode } from '../../src/lib/codes.ts';
import { normaliseCode } from '../../src/lib/number.ts';
import { formatMoney, parseMoney } from '../../src/lib/money.ts';
import { importPrivateKey, readTicket, signTicket } from '../../src/lib/ticket-code.ts';
import { formatTime, instantsAt, localDate, toLocalInput, weekdayIndex, zoneAbbreviation } from '../../src/lib/time.ts';
import { can, type Permission, type Role } from '../../src/server/permissions.ts';

const LONDON = 'Europe/London';
const iso = (dates: Date[]) => dates.map((d) => d.toISOString());

describe('theatre time', () => {
  test('winter and summer', () => {
    expect(iso(instantsAt('2027-01-12T19:30', LONDON))).toEqual(['2027-01-12T19:30:00.000Z']);
    expect(iso(instantsAt('2027-07-12T19:30', LONDON))).toEqual(['2027-07-12T18:30:00.000Z']);
  });
  test('the hour that is skipped in March does not exist', () => {
    expect(instantsAt('2027-03-28T01:30', LONDON)).toEqual([]);
    expect(instantsAt('2027-03-28T02:00', LONDON)).toHaveLength(1);
  });
  test('the hour that repeats in October happens twice', () => {
    const twice = instantsAt('2027-10-31T01:30', LONDON);
    expect(iso(twice)).toEqual(['2027-10-31T00:30:00.000Z', '2027-10-31T01:30:00.000Z']);
    expect(twice.map((d) => zoneAbbreviation(d, LONDON))).toEqual(['BST', 'GMT']);
  });
  test('a run of evenings across the change keeps its time on the wall', () => {
    for (const day of ['2027-03-27', '2027-03-28', '2027-10-30', '2027-10-31']) {
      const [start] = instantsAt(`${day}T19:30`, LONDON);
      expect(formatTime(start as Date, LONDON)).toBe('19:30');
    }
  });
  test('zones with half hours, and midnight', () => {
    expect(iso(instantsAt('2027-01-01T00:00', 'Asia/Kathmandu'))).toEqual(['2026-12-31T18:15:00.000Z']);
    expect(instantsAt('2027-04-04T01:45', 'Australia/Lord_Howe')).toHaveLength(2);
    expect(toLocalInput(new Date('2027-07-11T23:30:00Z'), LONDON)).toBe('2027-07-12T00:30');
    expect(localDate(new Date('2027-07-11T23:30:00Z'), LONDON)).toBe('2027-07-12');
    expect(weekdayIndex(new Date('2027-07-11T23:30:00Z'), LONDON)).toBe(0);
  });
  test.each(['', '2027-02-30T10:00', '2027-01-01T25:00', '2027-01-01', 'x'])('nonsense: %j', (text) => {
    expect(instantsAt(text, LONDON)).toEqual([]);
  });
});

test('money', () => {
  expect(['12', '£12.50', '12.5', '0.07', ' 1200 '].map(parseMoney)).toEqual([1200, 1250, 1250, 7, 120000]);
  expect(['', '-1', '1.234', '1,50', '1e3', '12p'].map(parseMoney)).toEqual(Array(6).fill(undefined));
  expect([1200, 1250, 7].map((n) => formatMoney(n))).toEqual(['£12', '£12.50', '£0.07']);
});

test('codes that can be read over the phone', () => {
  expect(readableCode()).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  expect(normaliseCode(' ab1o-il9z ')).toBe('AB10-119Z');
});

describe('tickets', async () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = await importPrivateKey(pair.privateKey.export({ format: 'jwk' }) as JsonWebKey);
  const keys = { 1: pair.publicKey.export({ format: 'jwk' }) as JsonWebKey };
  const facts = {
    ticketId: '0b0e7c1a-5f0e-4d3c-9a43-0c7e62d1f001',
    performanceId: 'c3d5a1f2-7f1b-4a55-8a80-1f2e3d4c5b6a',
    seat: 'Stalls C12',
  };
  const code = await signTicket(key, 1, facts);

  test('round trip, short enough for an easy QR code', async () => {
    expect(await readTicket(code, keys)).toEqual(facts);
    expect(code.length).toBeLessThan(160);
  });
  test('any changed character is noticed', async () => {
    for (let i = 4; i < code.length - 1; i += 3) {
      const changed = code.slice(0, i) + (code[i] === 'A' ? 'B' : 'A') + code.slice(i + 1);
      // The first characters hold the key's number.
      expect([undefined, 'unknown_key']).toContain(await readTicket(changed, keys));
    }
  });
  test('wrong key, unknown key id, nonsense', async () => {
    expect(await readTicket(code, { 1: other.publicKey.export({ format: 'jwk' }) as JsonWebKey })).toBeUndefined();
    expect(await readTicket(code, { 2: keys[1] })).toBe('unknown_key');
    for (const text of ['', 'PT1.', 'PT1.????', 'https://example.com', `PT2.${code.slice(4)}`, `PT1.${'A'.repeat(5000)}`])
      expect(await readTicket(text, keys)).toBeUndefined();
  });
});

test('who may do what', () => {
  const table: Record<Permission, Role[]> = {
    'counter.sell': ['box_office'],
    'counter.refund': ['box_office'],
    'order.read': ['box_office'],
    'performance.manage': ['admin'],
    'history.read': ['admin'],
    'money.review': ['admin'],
    'door.scan': ['door'],
    'door.conflicts': ['admin', 'door'],
  };
  for (const [permission, roles] of Object.entries(table))
    expect((['box_office', 'admin', 'door'] as const).filter((r) => can(r, permission as Permission)).sort()).toEqual(roles.sort());
});
