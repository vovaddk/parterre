/* What the browser tests share: a visitor with an own address, performances, log in, accessibility check. */
import { randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, type BrowserContextOptions, test as base, expect, type Page } from '@playwright/test';
import { sellAtCounter } from '../../src/server/counter.ts';
import { createPool, one, type Pool, rows } from '../../src/server/db.ts';
import { createPerformance } from '../../src/server/performances.ts';

export const PASSWORD = 'e2e-password';
const address = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

interface Stage {
  pool: Pool;
  owner: Pool;
  /** A new performance at a time that no other test uses. */
  performance(play?: string): Promise<string>;
  sell(performance: string, seats: number[]): Promise<{ orderId: string; numbers: string[] }>;
}

export const test = base.extend<{ stage: Stage }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the names of the fixtures from this pattern
  stage: async ({}, use) => {
    const pool = createPool(process.env.E2E_APP_URL as string, 2);
    const owner = createPool(process.env.E2E_OWNER_URL as string, 1);
    const staff = async (login: string) =>
      (await one<{ id: string; login: string }>(pool, `select id, login from staff where login = $1`, [login])) as { id: string; login: string };
    await use({
      pool,
      owner,
      performance: async (play = 'the-weighing-room') => {
        for (;;) {
          const startsAt = new Date(Date.now() + randomInt(10, 30_000) * 5 * 3_600_000);
          startsAt.setUTCMinutes(30, 0, 0);
          try {
            return await createPerformance(pool, { productionId: play, startsAt, prices: { A: 3800, B: 2900, C: 2000, D: 1200 } }, await staff('admin'));
          } catch (error) {
            if (!(error as Error).message.includes('in use')) throw error;
          }
        }
      },
      sell: async (performance, seats) => {
        const sum = await one<{ n: number }>(pool, `select sum(price_minor)::int as n from house_seat h join zone_price z using (performance_id, zone) where h.performance_id = $1 and seat_id = any($2::int[])`, [performance, seats]);
        const { orderId } = await sellAtCounter(pool, { performanceId: performance, seatIds: seats, method: 'cash', expectedTotalMinor: sum?.n ?? 0, staff: await staff('boxoffice') });
        const tickets = await rows<{ number: string }>(pool, `select number from ticket where order_id = $1 order by seat_id`, [orderId]);
        return { orderId, numbers: tickets.map((t) => t.number) };
      },
    });
    await Promise.all([pool.end(), owner.end()]);
  },
  extraHTTPHeaders: async ({}, use) => use({ 'x-forwarded-for': address() }), // biome-ignore lint/correctness/noEmptyPattern: as above
  page: async ({ page }, use) => {
    const problems = watch(page);
    await use(page);
    expect(problems, 'errors in the browser console').toEqual([]);
  },
});
export { expect };

/** Collects script errors and content security policy violations. */
export function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on('pageerror', (e) => {
    // Chromium reports it as an error when it skips the fade between two pages, for example because the
    // next page came too quickly. The page itself is shown as usual, only without the fade.
    if (!e.message.startsWith('Transition was aborted because of invalid state')) problems.push(e.message);
  });
  page.on('console', (m) => {
    // Refusals and lost connections are what some tests are about.
    if (m.type() === 'error' && !/Failed to load resource|ERR_INTERNET_DISCONNECTED/.test(m.text())) problems.push(m.text());
  });
  return problems;
}

export const newVisitor = (browser: Browser, options: BrowserContextOptions = {}) =>
  browser.newContext({ baseURL: process.env.E2E_URL as string, locale: 'en-GB', extraHTTPHeaders: { 'x-forwarded-for': address() }, ...options });

export async function logIn(page: Page, login: 'boxoffice' | 'admin' | 'door'): Promise<void> {
  await page.goto('/staff/login');
  await page.getByLabel('Login').fill(login);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page).not.toHaveURL(/login/);
}

export async function accessible(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 4).join(' | ')}`)).toEqual([]);
}
