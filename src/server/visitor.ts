import type { AstroCookies } from 'astro';
import type { Queryable } from './db.ts';
import { findOrderByToken } from './holds.ts';
import type { OrderRow } from './locks.ts';

/*
 * A buyer has no account. The browser remembers the links of its last orders in
 * one cookie that scripts cannot read, so a lost link can be found again here.
 */
const COOKIE = 'parterre-orders';
const REMEMBER = 10;

export const rememberedTokens = (cookies: AstroCookies): string[] =>
  (cookies.get(COOKIE)?.value ?? '').split('.').filter((t) => /^[\w-]{32}$/.test(t)).slice(0, REMEMBER);

export function rememberOrder(cookies: AstroCookies, token: string): void {
  const tokens = [token, ...rememberedTokens(cookies).filter((t) => t !== token)].slice(0, REMEMBER);
  cookies.set(COOKIE, tokens.join('.'), {
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge: 180 * 24 * 3600,
  });
}

export async function rememberedOrders(
  q: Queryable,
  cookies: AstroCookies,
): Promise<{ token: string; order: OrderRow }[]> {
  const found = await Promise.all(
    rememberedTokens(cookies).map(async (token) => ({ token, order: await findOrderByToken(q, token) })),
  );
  return found.filter((f): f is { token: string; order: OrderRow } => f.order !== undefined);
}

export const isRunning = (order: OrderRow, now = new Date()): boolean =>
  order.status === 'held' && order.hold_until !== null && order.hold_until > now;
