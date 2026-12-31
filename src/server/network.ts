import { isIPv6 } from 'node:net';

/** The eight groups of an IPv6 address, each as four digits. */
function groups(address: string): string[] {
  // The last 32 bits may be written like an IPv4 address.
  const plain = address.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) =>
    [a * 256 + +b, c * 256 + +d].map((n) => n.toString(16)).join(':'),
  );
  const [head = '', tail] = plain.split('::');
  const [left, right] = [head, tail ?? ''].map((part) => (part ? part.split(':') : [])) as [string[], string[]];
  const missing = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(missing).fill('0'), ...right].map((g) => g.toLowerCase().padStart(4, '0'));
}

/**
 * What counts as one visitor's address. A household usually has a whole /64 of
 * IPv6, so only the first half of such an address counts.
 */
export function networkOf(address: string): string {
  const bare = address.replace(/^\[|\]$|%.*$/g, '');
  if (!isIPv6(bare)) return bare;
  const g = groups(bare);
  if (g.slice(0, 6).join(':') === '0000:0000:0000:0000:0000:ffff') {
    const [high, low] = g.slice(6).map((x) => Number.parseInt(x, 16)) as [number, number];
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  return g.slice(0, 4).join(':');
}

/**
 * Each trusted proxy adds one address at the end of X-Forwarded-For. Anything
 * further left was written by the visitor and proves nothing.
 */
export function visitorAddress(connected: string, forwardedFor: string | null, trustedProxies: number): string {
  if (trustedProxies === 0) return connected;
  const chain = (forwardedFor ?? '').split(',').map((a) => a.trim());
  return chain.at(-trustedProxies) || connected;
}
