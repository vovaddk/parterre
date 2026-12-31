import { writeFile } from 'node:fs/promises';
import { chromium, type Page } from '@playwright/test';
import { accessible, expect, logIn, newVisitor, test, watch } from './stage.ts';

async function openDoor(page: Page, performance: string, name: string) {
  await logIn(page, 'door');
  await page.locator('html[data-door="ready"]').waitFor();
  await page.locator('#offline-ready[data-ready="yes"]').waitFor();
  // Performances in these tests are years apart; the form offers only the next few.
  await page.locator('#performance').evaluate((s: HTMLSelectElement, id) => s.replaceChildren(new Option('Test', id)), performance);
  await page.getByLabel('Name of this phone').fill(name);
  await page.getByRole('button', { name: 'Fetch the ticket list' }).click();
  await expect(page.getByLabel('Ticket number')).toBeVisible();
}
const enter = async (page: Page, number: string) => {
  await page.getByLabel('Ticket number').fill(number);
  await page.getByRole('button', { name: 'Check' }).click();
};
const verdict = (page: Page) => page.getByRole('alertdialog');
const next = (page: Page) => page.getByRole('button', { name: 'Next guest' }).click();

test('two phones without a connection let the same ticket in, and the report names both', async ({ browser, page, stage }) => {
  const performance = await stage.performance();
  const { numbers } = await stage.sell(performance, [1, 2]);
  const number = numbers[0] as string;
  const left = await newVisitor(browser, { viewport: { width: 390, height: 844 } });
  const right = await newVisitor(browser, { viewport: { width: 390, height: 844 } });
  const phones = [
    { context: left, page: await left.newPage(), name: 'Main doors' },
    { context: right, page: await right.newPage(), name: 'Side door' },
  ];
  for (const p of phones) {
    const problems = watch(p.page);
    await openDoor(p.page, performance, p.name);
    await accessible(p.page);
    await p.context.setOffline(true);
    // The page opens from the phone, and it remembers its list.
    await p.page.reload();
    await expect(p.page.getByText('0 of 2 inside')).toBeVisible();
    await enter(p.page, number);
    await expect(verdict(p.page)).toContainText('Let in');
    await expect(verdict(p.page)).toContainText('Checked on this phone only');
    await accessible(p.page);
    await next(p.page);
    await enter(p.page, number);
    await expect(verdict(p.page)).toContainText('Stop');
    await expect(verdict(p.page)).toContainText('Let in by this phone');
    await next(p.page);
    await expect(p.page.getByText(/1 scan waiting/)).toBeVisible();
    expect(problems).toEqual([]);
  }
  for (const p of phones) {
    await p.context.setOffline(false);
    await expect(p.page.getByText('Connected')).toBeVisible({ timeout: 25_000 });
  }
  await expect(phones[1]?.page.getByText(/also let in at .* Main doors/) as ReturnType<Page['getByText']>).toBeVisible();
  await logIn(page, 'door');
  await page.goto(`/staff/conflicts?performance=${performance}`);
  await expect(page.getByRole('cell', { name: 'Main doors' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Side door' })).toBeVisible();
  await left.close();
  await right.close();
});

test('online: refunded, wrong number, and logging out clears the phone', async ({ page, stage }) => {
  const performance = await stage.performance();
  const { numbers } = await stage.sell(performance, [1]);
  await openDoor(page, performance, 'Main doors');
  await enter(page, 'nope');
  await expect(verdict(page)).toContainText('Number not found');
  await next(page);
  await enter(page, (numbers[0] as string).toLowerCase());
  await expect(verdict(page)).toContainText('Let in');
  await expect(page.getByRole('button', { name: 'Next guest' })).toBeFocused();
  await next(page);
  await page.getByRole('button', { name: /Log out/ }).click();
  await expect(page).toHaveURL(/login/);
  expect(await page.evaluate(() => caches.has('parterre-door'))).toBe(false);
});

const [W, H] = [640, 480];

/** What a camera sees when it looks at these tickets of an order, as frames of a raw video. */
async function pictures(office: Page, orderId: string): Promise<Buffer[]> {
  await logIn(office, 'boxoffice');
  await office.goto(`/staff/orders/${orderId}`);
  const codes = office.locator('svg.qr');
  await codes.first().waitFor();
  const frames: Buffer[] = [];
  for (const code of await codes.all()) {
    const grey = await code.evaluate(
      async (svg, [w, h]) => {
        const image = new Image();
        const copy = svg.cloneNode(true) as SVGElement;
        copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        copy.setAttribute('width', '400');
        copy.setAttribute('height', '400');
        image.src = `data:image/svg+xml;base64,${btoa(copy.outerHTML)}`;
        await image.decode();
        const c = Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext('2d') as CanvasRenderingContext2D;
        c.fillStyle = '#999';
        c.fillRect(0, 0, w, h);
        c.drawImage(image, 120, 40, 400, 400);
        const { data } = c.getImageData(0, 0, w, h);
        return Array.from({ length: w * h }, (_, i) => data[i * 4] as number);
      },
      [W, H] as const,
    );
    frames.push(Buffer.concat([Buffer.from('FRAME\n'), Buffer.from(grey), Buffer.alloc((W * H) / 2, 128)]));
  }
  return frames;
}

/** A browser whose camera plays the frames, five a second, over and over. */
async function phoneWithCamera(file: string, frames: Buffer[]) {
  await writeFile(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F5:1 Ip A1:1 C420mpeg2\n`), ...frames]));
  const withCamera = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${file}`],
  });
  return { withCamera, door: await (await newVisitor(withCamera, { permissions: ['camera'] })).newPage() };
}

test('the camera reads the code from a printed ticket', async ({ page, stage }, info) => {
  test.slow();
  const performance = await stage.performance();
  const { orderId } = await stage.sell(performance, [1]);
  const [ticket] = (await pictures(page, orderId)) as [Buffer];
  const { withCamera, door } = await phoneWithCamera(info.outputPath('ticket.y4m'), [ticket, ticket]);
  const problems = watch(door);
  await openDoor(door, performance, 'Main doors');
  await door.getByRole('button', { name: 'Turn the camera on' }).click();
  await expect(verdict(door)).toContainText('Let in', { timeout: 20_000 });
  await expect(verdict(door)).toContainText('Stalls A1');
  // The same ticket stays in view: that is one guest and not a second attempt.
  await next(door);
  await door.waitForTimeout(1_500);
  await expect(verdict(door)).toBeHidden();
  expect(problems).toEqual([]);
  await withCamera.close();
});

test('the next guest holds the ticket up before "Next guest" is pressed, and is not overlooked', async ({ page, stage }, info) => {
  test.slow();
  const performance = await stage.performance();
  const { orderId } = await stage.sell(performance, [1, 2]);
  const [first, second] = (await pictures(page, orderId)) as [Buffer, Buffer];
  const frames = [...Array<Buffer>(10).fill(first), ...Array<Buffer>(75).fill(second)];
  const { withCamera, door } = await phoneWithCamera(info.outputPath('two.y4m'), frames);
  await openDoor(door, performance, 'Main doors');
  await door.getByRole('button', { name: 'Turn the camera on' }).click();
  await expect(verdict(door)).toContainText('Stalls A1', { timeout: 20_000 });
  await door.waitForTimeout(4_000); // by now the second ticket has been in view for a while
  await next(door);
  await expect(verdict(door)).toContainText('Stalls A2', { timeout: 4_000 });
  await expect(verdict(door)).toContainText('Let in');
  await withCamera.close();
});

test('a phone needs a name that can be read', async ({ page, stage }) => {
  await logIn(page, 'door');
  await page.locator('html[data-door="ready"]').waitFor();
  await page.locator('#performance').evaluate((s: HTMLSelectElement, id) => s.replaceChildren(new Option('Test', id)), await stage.performance());
  await page.getByLabel('Name of this phone').fill('   ');
  await page.getByRole('button', { name: 'Fetch the ticket list' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Give this phone a name' })).toBeVisible();
  await expect(page.getByLabel('Ticket number')).toBeHidden();
});

test('a new version is published while the phone is open: the stored copy stays whole and opens without a connection', async ({ page, stage }) => {
  const performance = await stage.performance();
  const { numbers } = await stage.sell(performance, [1]);
  await openDoor(page, performance, 'Main doors');
  await page.route('**/door', async (route) => {
    if (route.request().resourceType() !== 'fetch') return route.fallback();
    const response = await route.fetch();
    const newer = (await response.text()).replace(/\/_astro\/[\w.-]+\.js/, '/_astro/door.NEWER.js');
    expect(newer).toContain('NEWER');
    return route.fulfill({ response, body: newer });
  });
  await page.reload();
  await expect(page.getByText('Opened from this phone.')).toBeVisible();
  const stored = await page.evaluate(async () => {
    const cache = await caches.open('parterre-door');
    const html = (await (await cache.match('/door'))?.text()) ?? '';
    const files = [...html.matchAll(/(?:src|href)="(\/_astro\/[^"]+)"/g)].map((m) => m[1] as string);
    return { files: files.length, newer: html.includes('NEWER'), missing: (await Promise.all(files.map(async (f) => ((await cache.match(f)) ? [] : [f])))).flat() };
  });
  expect(stored).toMatchObject({ newer: false, missing: [] });
  expect(stored.files).toBeGreaterThan(0);
  await page.context().setOffline(true);
  await page.reload();
  await enter(page, numbers[0] as string);
  await expect(verdict(page)).toContainText('Let in');
});
