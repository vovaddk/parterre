import type { Page } from '@playwright/test';
import { one, type Pool } from '../../src/server/db.ts';
import { cancelPerformance } from '../../src/server/refunds.ts';
import { createPerformance, movePerformance } from '../../src/server/performances.ts';
import { accessible, expect, newVisitor, test } from './stage.ts';

const seat = (page: Page, name: string) => page.getByRole('checkbox', { name: new RegExp(`^${name},`) });
const heading = (page: Page, name: string | RegExp) => expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
const notice = (page: Page) => page.getByRole('main');

async function hold(page: Page, performance: string, ...seats: string[]) {
  await page.goto(`/performances/${performance}`);
  for (const s of seats) await seat(page, s).check({ force: true });
  await page.getByRole('button', { name: /^Hold .* for 10 minutes$/ }).click();
  await heading(page, /held for you/);
}
async function goToBank(page: Page) {
  await page.getByLabel('Name for the tickets').fill('Wren Abbot');
  await page.getByLabel('Email').fill('wren@example.com');
  await page.getByRole('button', { name: /^Pay £/ }).click();
  await heading(page, 'Pretend bank');
}
const staffId = async (pool: Pool) => (await one<{ id: string; login: string }>(pool, `select id, login from staff where login = 'admin'`, [])) as { id: string; login: string };
const count = async (pool: Pool, table: 'ticket' | 'refund', performance: string) =>
  (await one<{ n: number }>(pool, `select count(*)::int as n from ${table} x join payment p on p.id = x.payment_id join sale_order o on o.id = p.order_id where o.performance_id = $1`, [performance]))?.n;
/** As if this many minutes had gone by for every order of the performance. */
const pass = (owner: Pool, performance: string, minutes: number) =>
  owner.query(
    `with o as (update sale_order set hold_until = hold_until - make_interval(mins => $2), created_at = created_at - make_interval(mins => $2) where performance_id = $1)
     update claim set during = tstzrange(lower(during) - make_interval(mins => $2), upper(during) - make_interval(mins => $2)) where performance_id = $1`,
    [performance, minutes],
  );

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('seats are ticked, paid for, and become tickets', async ({ page, stage }) => {
    const performance = await stage.performance();
    await hold(page, performance, 'Stalls C5', 'Stalls C6');
    await expect(page.getByText(/^Held until \d\d:\d\d$/)).toBeVisible();
    await goToBank(page);
    await page.getByRole('button', { name: 'Approve the payment' }).click();
    await heading(page, '2 tickets');
    await expect(page.getByRole('img', { name: /Code of ticket/ })).toHaveCount(2);
    expect(await count(stage.pool, 'ticket', performance)).toBe(2);
    await page.getByRole('link', { name: 'Your orders' }).first().click();
    await expect(notice(page)).toContainText('Stalls C5, Stalls C6');
  });

  test('the theatre chooses three seats together', async ({ page, stage }) => {
    await page.goto(`/performances/${await stage.performance()}`);
    await page.getByLabel('Seats together').selectOption('3');
    await page.getByRole('button', { name: 'Hold the best ones' }).click();
    await heading(page, '3 seats held for you');
  });

  test('sending the form without a seat says what is missing', async ({ page, stage }) => {
    await page.goto(`/performances/${await stage.performance()}`);
    await page.getByRole('button', { name: /^Hold these seats/ }).click();
    await expect(page.getByRole('alert')).toContainText(/seat/i);
  });
});

test('a whole purchase with the keyboard alone', async ({ page, stage }) => {
  const performance = await stage.performance();
  await page.goto(`/performances/${performance}`);
  await expect(page.getByRole('grid', { name: 'Seat plan' })).toBeVisible();
  for (let i = 0; i < 30 && !(await page.evaluate(() => (document.activeElement as HTMLInputElement).name === 'seat')); i++) await page.keyboard.press('Tab');
  await expect(seat(page, 'Stalls A1')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');
  await expect(page.getByText('Stalls A2, Stalls A3. £58 in all.')).toBeVisible();
  // The whole plan is one stop, so the next Tab leaves it.
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Hold 2 seats for 10 minutes' })).toBeFocused();
  await page.keyboard.press('Enter');
  await heading(page, '2 seats held for you');
  await page.getByLabel('Name for the tickets').focus();
  await page.keyboard.type('Wren Abbot');
  await page.keyboard.press('Tab');
  await page.keyboard.type('wren@example.com');
  await page.keyboard.press('Enter');
  await heading(page, 'Pretend bank');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await heading(page, '2 tickets');
  expect(await count(stage.pool, 'ticket', performance)).toBe(2);
});

test('two visitors want one seat: the second is told and keeps the other choice', async ({ browser, page, stage }) => {
  const performance = await stage.performance();
  await page.goto(`/performances/${performance}`);
  await seat(page, 'Stalls D9').check({ force: true });
  await seat(page, 'Stalls D10').check({ force: true });
  const other = await newVisitor(browser);
  await hold(await other.newPage(), performance, 'Stalls D9');
  await page.getByRole('button', { name: /^Hold 2 seats/ }).click();
  await expect(page.getByRole('alert')).toContainText(/D9|taken/);
  await expect(seat(page, 'Stalls D9')).toBeDisabled();
  await expect(seat(page, 'Stalls D10')).toBeChecked();
  await other.close();
});

test('an open plan shows by itself that somebody took a seat', async ({ browser, page, stage }) => {
  const performance = await stage.performance();
  await page.goto(`/performances/${performance}`);
  await seat(page, 'Stalls E4').check({ force: true });
  const other = await newVisitor(browser);
  await hold(await other.newPage(), performance, 'Stalls E4');
  await expect(page.getByText('Somebody else has just taken Stalls E4.')).toBeVisible({ timeout: 20_000 });
  await expect(seat(page, 'Stalls E4')).not.toBeChecked();
  await other.close();
});

test('one order takes eight seats and not nine', async ({ page, stage }) => {
  await page.goto(`/performances/${await stage.performance()}`);
  for (let i = 1; i <= 8; i++) await seat(page, `Stalls H${i}`).check({ force: true });
  await seat(page, 'Stalls H9').click({ force: true });
  await expect(page.getByText(/^8 seats is the most/)).toBeVisible();
  await expect(seat(page, 'Stalls H9')).not.toBeChecked();
});

for (const [button, name] of [
  ['Approve, but lose the webhook', 'the message of the bank is lost'],
  ['Approve, and send the webhook three times', 'the message comes three times'],
  ['Approve, and send a late "failed" after it', 'an old message comes last'],
] as const)
  test(`one payment gives one ticket when ${name}`, async ({ page, stage }) => {
    const performance = await stage.performance();
    await hold(page, performance, 'Stalls F1');
    await goToBank(page);
    await page.getByRole('button', { name: button }).click();
    await heading(page, '1 ticket');
    await page.reload();
    await heading(page, '1 ticket');
    expect(await count(stage.pool, 'ticket', performance)).toBe(1);
    expect(await count(stage.pool, 'refund', performance)).toBe(0);
  });

test('the bank never learns the secret link, and coming back needs the browser that made the order', async ({ browser, page, stage }) => {
  const performance = await stage.performance();
  await hold(page, performance, 'Stalls F2');
  const token = page.url().split('/').pop() as string;
  await goToBank(page);
  const checkout = page.url().split('/').pop() as string;
  const { rows } = await stage.owner.query(`select c::text as everything, return_url from fakebank.checkout c where id = $1`, [checkout]);
  expect(rows[0].everything).not.toContain(token);
  const stranger = await newVisitor(browser);
  const other = await stranger.newPage();
  await other.goto(rows[0].return_url);
  await heading(other, 'Your orders');
  await expect(other.getByText('does not remember any orders')).toBeVisible();
  await stranger.close();
  await page.getByRole('button', { name: 'Approve the payment' }).click();
  await heading(page, '1 ticket');
});

test('after a declined payment the seats are still held and a second try works', async ({ page, stage }) => {
  const performance = await stage.performance();
  await hold(page, performance, 'Stalls F2');
  await goToBank(page);
  await page.getByRole('button', { name: 'Decline the payment' }).click();
  await expect(page.getByRole('alert')).toContainText('Nothing was charged');
  await accessible(page);
  await goToBank(page);
  await page.getByRole('button', { name: 'Approve the payment' }).click();
  await heading(page, '1 ticket');
});

test('money that arrives after the seat was sold to somebody else goes back', async ({ page, stage }) => {
  const performance = await stage.performance();
  await hold(page, performance, 'Stalls F3');
  await goToBank(page);
  await pass(stage.owner, performance, 11);
  const f3 = await one<{ id: number }>(stage.pool, `select id from seat where row_label = 'F' and number = 3`, []);
  await stage.sell(performance, [f3?.id as number]);
  await page.getByRole('button', { name: 'Approve the payment' }).click();
  await heading(page, 'You are getting your money back');
  await expect(notice(page)).toContainText('£');
  expect(await count(stage.pool, 'refund', performance)).toBe(1);
  expect(await count(stage.pool, 'ticket', performance)).toBe(1); // the one from the counter
  await accessible(page);
});

test('a late payment for seats that are still free gives the tickets', async ({ page, stage }) => {
  const performance = await stage.performance();
  await hold(page, performance, 'Stalls F4');
  await goToBank(page);
  await pass(stage.owner, performance, 11);
  await page.getByRole('button', { name: 'Approve the payment' }).click();
  await heading(page, '1 ticket');
});

test('letting the seats go frees them at once, and an expired order says so', async ({ page, stage }) => {
  const performance = await stage.performance();
  await hold(page, performance, 'Stalls G1');
  await page.getByRole('button', { name: 'Let the seats go' }).click();
  await expect(seat(page, 'Stalls G1')).toBeEnabled();
  await hold(page, performance, 'Stalls G2');
  await pass(stage.owner, performance, 11);
  await page.reload();
  await heading(page, 'The ten minutes are over');
  await accessible(page);
  await page.getByRole('link', { name: 'Choose seats again' }).click();
  await expect(seat(page, 'Stalls G2')).toBeEnabled();
});

test('a moved performance: the ticket stays valid and can be returned', async ({ page, stage }) => {
  const performance = await stage.performance();
  await hold(page, performance, 'Stalls G3');
  await goToBank(page);
  await page.getByRole('button', { name: 'Approve the payment' }).click();
  await heading(page, '1 ticket');
  const p = await one<{ starts_at: Date }>(stage.pool, 'select starts_at from performance where id = $1', [performance]);
  await movePerformance(stage.pool, performance, new Date((p?.starts_at as Date).getTime() + 3_600_000), 'The set arrived late.', await staffId(stage.pool));
  await page.reload();
  await expect(notice(page)).toContainText('Your tickets are valid for the new time.');
  await accessible(page);
  await page.getByRole('button', { name: /^Return the tickets/ }).click();
  await heading(page, 'These tickets are no longer valid');
  await expect(page.getByRole('img', { name: /Code of ticket/ })).toHaveCount(0);
  expect(await count(stage.pool, 'refund', performance)).toBe(1);
});

test('a cancelled performance cannot be bought and pays everybody back', async ({ page, stage }) => {
  const performance = await stage.performance();
  await hold(page, performance, 'Stalls G4');
  await goToBank(page);
  await page.getByRole('button', { name: 'Approve the payment' }).click();
  await heading(page, '1 ticket');
  await cancelPerformance(stage.pool, performance, 'Flood in the cellar.', await staffId(stage.pool));
  await page.reload();
  await expect(notice(page)).toContainText('This performance has been cancelled.');
  expect(await count(stage.pool, 'refund', performance)).toBe(1);
  await page.goto(`/performances/${performance}`);
  await expect(page.getByRole('button', { name: /^Hold/ })).toHaveCount(0);
});

test('the shared programme never carries what belongs to one visitor', async ({ browser, page, stage }) => {
  const performance = await stage.performance();
  await hold(page, performance, 'Stalls J1');
  await page.goto('/');
  await expect(page.getByRole('link', { name: /1 seat held for you until/ })).toBeVisible();
  const other = await newVisitor(browser);
  const response = await other.request.get('/');
  expect(response.headers()['x-astro-cache']).toBe('HIT');
  expect(response.headers()['set-cookie']).toBeUndefined();
  expect(await response.text()).not.toContain('held for you');
  const stranger = await other.newPage();
  await stranger.goto('/');
  await stranger.waitForLoadState('networkidle');
  await expect(stranger.getByRole('link', { name: 'Your orders' })).toBeVisible();
  await expect(stranger.getByRole('link', { name: /held for you/ })).toHaveCount(0);
  await other.close();
});

test('headers, secret pages and wrong addresses', async ({ page, stage }) => {
  await hold(page, await stage.performance(), 'Stalls J2');
  const order = await page.request.get(page.url());
  expect(order.headers()['cache-control']).toContain('no-store');
  expect(order.headers()['referrer-policy']).toBe('same-origin');
  expect(await order.text()).toContain('noindex');
  const home = (await page.request.get('/')).headers();
  expect(home['content-security-policy']).toContain("default-src 'self'");
  expect(home['content-security-policy']).not.toContain('unsafe-inline');
  expect(home['x-frame-options']).toBe('DENY');
  for (const path of ['/orders/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '/orders/x', '/performances/x', '/performances/00000000-0000-4000-8000-000000000000', '/plays/x', '/api/performances/x', '/fake-bank/x', '/nothing'])
    expect((await page.request.get(path)).status(), path).toBe(404);
  expect((await page.request.get('/plays/%00')).status()).toBe(400);
  // Another site cannot make a visitor's browser send a form here.
  const forged = await page.request.post(page.url(), { headers: { origin: 'https://evil.example' }, form: { token: 'x' } });
  expect(forged.status()).toBe(403);
});

test('pages pass the accessibility check and fit every width', async ({ page, stage }) => {
  test.slow();
  const performance = await stage.performance('the-understudys-dog');
  await stage.sell(performance, [1, 2, 3, 40, 41]);
  // Something for the programme to show: two weeks with two performances on some days.
  const midnight = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  for (const [day, play] of ['a-short-history-of-fog', 'the-weighing-room', 'eleven-ways-to-leave-a-lighthouse', 'the-understudys-dog'].flatMap((play, i) => [[i + 1, play], [i + 8, play]] as const))
    for (const hour of day % 2 ? [14, 19] : [19])
      await createPerformance(stage.pool, { productionId: play, startsAt: new Date(midnight + (day * 24 + hour) * 3_600_000), prices: { A: 3800, B: 2900, C: 2000, D: 1200 } }, await staffId(stage.pool));
  await hold(page, performance, 'Stalls B1');
  const order = page.url();
  for (const path of ['/', '/plays/the-understudys-dog', `/performances/${performance}`, order, '/orders', '/visit', '/nothing'])
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${path} at ${width}`).toBeLessThanOrEqual(0);
      if (width === 320 || width === 1440) await accessible(page);
    }
});
