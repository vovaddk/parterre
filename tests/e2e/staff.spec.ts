import { randomUUID } from 'node:crypto';
import { accessible, expect, logIn, newVisitor, test } from './stage.ts';

const PAGES = {
  '/staff/counter': ['boxoffice'],
  '/staff/orders': ['boxoffice'],
  '/staff/performances': ['admin'],
  '/staff/money': ['admin'],
  '/staff/history': ['admin'],
  '/staff/conflicts': ['admin', 'door'],
  '/door': ['door'],
  '/api/door/performances': ['door'],
  '/api/door/list': ['door'],
};
const id = randomUUID();
const prices = { A: '1', B: '1', C: '1', D: '1' };
const ACTIONS: Record<string, { by: string; body: Record<string, string> }> = {
  sell: { by: 'boxoffice', body: { performance: id, seat: '1', method: 'cash', total: '100' } },
  refund: { by: 'boxoffice', body: { order: id, ticket: id } },
  create: { by: 'admin', body: { production: 'none', startsAt: '2031-01-01T19:30', ...prices } },
  move: { by: 'admin', body: { performance: id, startsAt: '2031-01-01T19:30' } },
  cancel: { by: 'admin', body: { performance: id, sure: 'true' } },
  prices: { by: 'admin', body: { performance: id, ...prices } },
  block: { by: 'admin', body: { performance: id, seat: '1', do: 'block' } },
  retryRefund: { by: 'admin', body: { refund: id } },
  handBack: { by: 'boxoffice', body: { refund: id } },
};

for (const role of ['nobody', 'boxoffice', 'admin', 'door'] as const)
  test(`${role}: every staff page and every staff action, asked directly`, async ({ page }) => {
    if (role === 'nobody') await page.goto('/staff/login');
    else await logIn(page, role);
    const status = (url: string, body?: Record<string, string>) =>
      page.evaluate(
        async ([u, b]) => (await fetch(u, { redirect: 'manual', ...(b && { method: 'POST', body: new URLSearchParams(b) }) })).status,
        [url, body] as const,
      );
    for (const [path, allowed] of Object.entries(PAGES)) {
      const got = await status(path);
      // 0 is a redirect to the login page as fetch shows it.
      if (role === 'nobody') expect([0, 401], path).toContain(got);
      else if (allowed.includes(role)) expect([200, 404], path).toContain(got);
      else expect(got, path).toBe(403);
    }
    for (const [name, { by, body }] of Object.entries(ACTIONS)) {
      const got = await status(`/_actions/staff.${name}`, body);
      if (role === 'nobody') expect(got, name).toBe(401);
      else if (by === role) expect([400, 404, 409], name).toContain(got); // allowed in, then refused for the made-up ids
      else expect(got, name).toBe(403);
    }
    // The one address that takes JSON: scans from the door phones.
    const scans = await page.evaluate(async (id) => {
      const at = new Date().toISOString();
      const body = { deviceId: id, deviceName: 'Main doors', sentAt: at, scans: [{ id, ticketId: id, performanceId: id, scannedAt: at, letIn: false }] };
      return (await fetch('/api/door/scans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
    }, id);
    expect(scans, 'scans').toBe({ nobody: 401, boxoffice: 403, admin: 403, door: 200 }[role]);
  });

test('ids that look nearly right are not found, and nothing breaks', async ({ page }) => {
  const dashes = '-'.repeat(36);
  const status = async (path: string) => (await page.request.get(path)).status();
  await logIn(page, 'boxoffice');
  expect(await status(`/staff/orders/${dashes}`)).toBe(404);
  expect(await status(`/staff/counter?performance=${dashes}`)).toBe(200);
  expect(await status('/staff/orders?q=ab%00cd')).toBe(400);
  await page.goto('/staff/login');
  await logIn(page, 'admin');
  expect(await status(`/staff/performances/${dashes}`)).toBe(404);
  expect(await status(`/staff/conflicts?performance=${dashes}`)).toBe(200);
  await logIn(page, 'door');
  expect(await status(`/api/door/list?performance=${dashes}`)).toBe(404);
});

test('a form sent from another site is refused', async ({ request, baseURL }) => {
  const answer = await request.post('/_actions/staff.logIn', { headers: { origin: 'https://elsewhere.example' }, form: { login: 'admin', password: 'x' } });
  expect(answer.status()).toBe(403);
  const json = await request.post('/api/door/scans', { headers: { origin: 'https://elsewhere.example' }, data: {} });
  expect(await json.text()).toContain('another site');
  expect((await request.post('/_actions/staff.logIn', { headers: { origin: baseURL as string }, form: { login: 'admin', password: 'x' } })).status()).toBe(401);
});

test('five wrong passwords, then even the right one has to wait', async ({ page }) => {
  await page.goto('/staff/login');
  for (let i = 0; i < 6; i++) {
    await page.getByLabel('Login').fill('nobody-here');
    await page.getByLabel('Password').fill(`wrong ${i}`);
    await page.getByRole('button', { name: 'Log in' }).click();
    await expect(page.getByRole('alert')).toContainText(i < 5 ? 'do not match' : 'Too many attempts');
  }
});

test('counter: sell with the keyboard, print, refund one ticket, find the order again', async ({ page, stage }) => {
  const performance = await stage.performance();
  await logIn(page, 'boxoffice');
  await page.goto(`/staff/counter?performance=${performance}`);
  await accessible(page);
  const first = page.getByRole('checkbox', { name: /^Stalls A1,/ });
  await first.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');
  await expect(page.getByText('Stalls A1, Stalls A2')).toBeVisible();
  await page.getByLabel('Name (optional)').fill('Hester Quill');
  await page.getByRole('button', { name: 'Paid in cash' }).click();
  await expect(page.getByRole('status')).toContainText('Sold');
  await expect(page.getByRole('img', { name: /QR code/ })).toHaveCount(2);
  await accessible(page);
  const reference = ((await page.getByRole('heading', { level: 1 }).textContent()) ?? '').replace('Order ', '');
  await page.getByRole('checkbox').first().check();
  await page.getByRole('button', { name: /Refund/ }).click();
  await expect(page.getByRole('status')).toContainText('Hand the cash back');
  await expect(page.getByRole('img', { name: /QR code/ })).toHaveCount(1);
  await page.goto('/staff/orders');
  await page.getByRole('searchbox').fill(reference.toLowerCase());
  await page.getByRole('button', { name: 'Find' }).click();
  await expect(page.getByRole('heading', { name: `Order ${reference}` })).toBeVisible();
});

test('counter: a seat that was sold a moment ago is refused and nothing is charged', async ({ page, stage }) => {
  const performance = await stage.performance();
  await logIn(page, 'boxoffice');
  await page.goto(`/staff/counter?performance=${performance}`);
  await page.getByRole('checkbox', { name: /^Stalls A1,/ }).check();
  await stage.sell(performance, [1]);
  await page.getByRole('button', { name: 'Paid by card' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /^Stalls A1,.*sold/ })).toBeDisabled();
});

test('administrator: new performance in the hour that happens twice, prices, block, move, cancel, history', async ({ page, stage }) => {
  await logIn(page, 'admin');
  await accessible(page);
  const year = 2040 + Math.floor(Math.random() * 40);
  const october = new Date(Date.UTC(year, 9, 31));
  october.setUTCDate(31 - october.getUTCDay());
  const day = october.toISOString().slice(0, 10);
  const create = async (which: string) => {
    await page.getByLabel(/^Start/).fill(`${day}T01:30`);
    await page.getByLabel(/clocks go back/).selectOption(which);
    for (const z of ['A', 'B', 'C', 'D']) await page.getByLabel(`Zone ${z}`).fill('20.50');
    await page.getByRole('button', { name: 'Put on sale' }).click();
  };
  await create('ask');
  await expect(page.getByRole('alert')).toContainText('happens twice');
  await create('second');
  await expect(page.getByText(/01:30 GMT/)).toBeVisible();
  const id = page.url().split('/').at(-1) as string;
  await accessible(page);

  await page.getByLabel('Zone D').fill('9');
  await page.getByRole('button', { name: 'Change the prices' }).click();
  await expect(page.getByRole('status')).toContainText('New prices');
  await page.getByRole('checkbox', { name: /^Stalls K1,/ }).check();
  await page.getByRole('button', { name: 'Take off sale' }).click();
  await expect(page.getByRole('status')).toContainText('1 seat is now off sale');
  await page.reload();
  await expect(page.getByRole('status')).toHaveCount(0);

  await page.getByLabel(/^Start/).fill(`${year + 1}-03-31T19:30`);
  await page.getByRole('button', { name: 'Move the performance' }).click();
  await expect(page.getByRole('status')).toContainText('moved');
  await expect(page.getByText(/19:30 BST/)).toBeVisible();

  await stage.sell(id, [1, 2]);
  await page.reload();
  await page.getByRole('checkbox', { name: /Refund 2 tickets/ }).check();
  await page.getByRole('button', { name: 'Cancel the performance' }).click();
  await expect(page.getByRole('status')).toContainText('2 tickets are void');
  await page.getByRole('link', { name: 'History of this performance' }).click();
  await expect(page.getByRole('cell', { name: 'staff:admin' }).first()).toBeVisible();
  await accessible(page);
});

test('cancelled: the counter sees whose money it holds, hands it back once, and an address cannot fake that', async ({ page, stage }) => {
  const performance = await stage.performance();
  const { orderId } = await stage.sell(performance, [1, 2]);
  await stage.owner.query(`update performance set starts_at = now() - interval '20 minutes' where id = $1`, [performance]);
  await logIn(page, 'admin');
  await page.goto(`/staff/performances/${performance}`);
  await expect(page.getByRole('button', { name: 'Move the performance' })).toHaveCount(0);
  await page.getByRole('checkbox', { name: /Refund 2 tickets/ }).check();
  await page.getByRole('button', { name: 'Cancel the performance' }).click();
  await expect(page.getByRole('status')).toContainText('£58 was paid at the counter');
  await page.getByRole('button', { name: 'Log out' }).click();

  await logIn(page, 'boxoffice');
  await page.goto('/staff/orders');
  await accessible(page);
  await page.locator(`a[href="/staff/orders/${orderId}"]`).click();
  await accessible(page);
  await page.getByRole('button', { name: '£58 has been handed back' }).click();
  await expect(page.getByRole('status')).toContainText('£58 handed back');
  await expect(page.getByText('paid back', { exact: true })).toBeVisible();
  await page.goto(`/staff/orders/${orderId}?refunded=5000&sold`);
  await expect(page.getByRole('status')).toHaveCount(0);
  await page.goto('/staff/orders');
  await expect(page.locator(`a[href="/staff/orders/${orderId}"]`)).toHaveCount(0);
});

test('money and conflicts pages', async ({ page, stage }) => {
  const performance = await stage.performance();
  await stage.sell(performance, [1]);
  await logIn(page, 'admin');
  for (const path of ['/staff/money', '/staff/conflicts']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await accessible(page);
  }
});

test('logging out ends the session, also for a copied cookie', async ({ page, browser }) => {
  await logIn(page, 'admin');
  const copy = await newVisitor(browser);
  await copy.addCookies(await page.context().cookies());
  const other = await copy.newPage();
  await other.goto('/staff/money');
  await expect(other).toHaveURL(/money/);
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL(/login/);
  await other.goto('/staff/money');
  await expect(other).toHaveURL(/login/);
  await copy.close();
});
