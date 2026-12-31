/* What the server makes of a request before it does anything: address, origin, ids and typed text. */
import { describe, expect, test } from 'vitest';
import { line } from '../../src/lib/line.ts';
import { isUuid } from '../../src/lib/uuid.ts';
import { networkOf, visitorAddress } from '../../src/server/network.ts';
import { fromAnotherSite } from '../../src/server/same-origin.ts';

describe('the address that limits count', () => {
  test('without a proxy the header is only something the visitor wrote', () => {
    expect(visitorAddress('203.0.113.9', '198.51.100.1', 0)).toBe('203.0.113.9');
  });
  test('behind proxies only the entries they added count', () => {
    expect(visitorAddress('10.0.0.1', '1.1.1.1, 203.0.113.9', 1)).toBe('203.0.113.9');
    expect(visitorAddress('10.0.0.1', '1.1.1.1, 203.0.113.9, 10.0.0.2', 2)).toBe('203.0.113.9');
    expect(visitorAddress('10.0.0.1', null, 1)).toBe('10.0.0.1');
  });
  test('all ways to write an IPv6 address of one household are one', () => {
    for (const a of ['2001:db8::1', '2001:db8:0:0:1:2:3:4', '2001:0DB8::ffff', '[2001:db8::7]', '2001:db8::1%eth0'])
      expect(networkOf(a)).toBe('2001:0db8:0000:0000');
    expect(networkOf('2001:db8:0:1::1')).not.toBe(networkOf('2001:db8::1'));
    expect(networkOf('::1')).not.toBe(networkOf('2001:db8::1'));
  });
  test('an IPv4 address inside IPv6 is that IPv4 address', () => {
    for (const a of ['203.0.113.9', '::ffff:203.0.113.9', '::ffff:cb00:7109', '0:0:0:0:0:ffff:203.0.113.9']) expect(networkOf(a)).toBe('203.0.113.9');
  });
});

describe('a form from another site', () => {
  const asks = (headers: Record<string, string>, method = 'POST') =>
    fromAnotherSite(new Request('http://127.0.0.1:4321/orders/x', { method, headers }), 'https://tickets.example');
  test('is refused, whichever header gives it away', () => {
    expect(asks({ 'sec-fetch-site': 'cross-site' })).toBe(true);
    expect(asks({ 'sec-fetch-site': 'same-site' })).toBe(true);
    expect(asks({ origin: 'https://elsewhere.example' })).toBe(true);
    expect(asks({ origin: 'null' })).toBe(true);
    expect(asks({ origin: 'https://elsewhere.example', 'content-type': 'application/json' })).toBe(true);
  });
  test('our own form passes, also in a browser without Sec-Fetch-Site behind a proxy that ends TLS', () => {
    expect(asks({ 'sec-fetch-site': 'same-origin' })).toBe(false);
    expect(asks({ origin: 'https://tickets.example' })).toBe(false);
    expect(asks({})).toBe(false);
    expect(asks({ 'sec-fetch-site': 'cross-site' }, 'GET')).toBe(false);
  });
});

test('ids and typed text that PostgreSQL would refuse', () => {
  expect(isUuid('c3d5a1f2-7f1b-4a55-8a80-1f2e3d4c5b6a')).toBe(true);
  for (const bad of ['', '-'.repeat(36), 'c3d5a1f27f1b4a558a801f2e3d4c5b6a', 'c3d5a1f2-7f1b-4a55-8a80-1f2e3d4c5b6a ']) expect(isUuid(bad)).toBe(false);
  expect(line(10).parse('  Zoë O’Neil ')).toBe('Zoë O’Neil');
  for (const bad of ['a\0b', 'a\nb', 'x'.repeat(11)]) expect(line(10).safeParse(bad).success).toBe(false);
});
