/** The door page: joins the camera, the decision, the connection and the screen. */
import { formatTime } from '../../lib/time.ts';
import { plural } from '../../lib/words.ts';
import { reader, startCamera } from './camera.ts';
import { check, insideCount, type Shown, type Verdict } from './gate.ts';
import { Link } from './link.ts';
import { type SavedList, Store } from './store.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const main = document.querySelector('main') as HTMLElement;
const store = await Store.open();
void navigator.storage?.persist?.();

const device = {
  id: (await store.setting<string>('deviceId')) ?? crypto.randomUUID(),
  name: (await store.setting<string>('deviceName')) ?? '',
};
await store.saveSetting('deviceId', device.id);

let list: SavedList | undefined;
let stopCamera: (() => void) | undefined;
let checking = false;
let handled = { code: '', at: 0 };

const time = (iso: string) => {
  const zone = list?.timeZone ?? 'Europe/London';
  const at = new Date(iso);
  return Date.now() - at.getTime() > 20 * 3_600_000 ? at.toLocaleString('en-GB', { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' }) : formatTime(at, zone);
};

// ---- what the screen says about the connection ----

const link = new Link(store, () => device, () => void showState());

async function showState(): Promise<void> {
  const waiting = await store.waiting();
  const box = $('link');
  box.dataset.state = link.state;
  $('link-text').textContent = {
    online: waiting.length > 0 ? `Sending ${plural(waiting.length, 'scan')}` : 'Connected',
    offline: `No connection. ${waiting.length > 0 ? `${plural(waiting.length, 'scan')} waiting to be sent.` : 'Keep checking tickets.'}`,
    refused: 'The box office does not accept what this phone sends. Checking still works. Please tell the administrator.',
    login: `Log in again to send ${plural(waiting.length, 'scan')}. Checking still works.`,
  }[link.state];
  if (link.refused.size > 0 && link.state === 'online')
    $('link-text').textContent = `Connected, but the box office does not accept ${plural(link.refused.size, 'scan')} from this phone. Please tell the administrator.`;
  $('link-login').hidden = link.state !== 'login';
  if (!list) return;
  $('inside').textContent = `${await insideCount(store, list)} of ${list.tickets.filter((t) => t[3]).length} inside`;
  $('list-age').textContent = `List from ${time(list.madeAt)}`;
  const clashes = (await store.scansFor(list.performanceId)).filter(
    (s) => s.letIn && s.evening === list?.startsAt && s.state === 'sent' && s.answer?.result !== 'admitted',
  );
  $('clashes').hidden = clashes.length === 0;
  $('clash-list').replaceChildren(
    ...clashes.map((s) => {
      const item = document.createElement('li');
      const why =
        s.answer?.result === 'already_used'
          ? `also let in at ${s.answer.first ? `${time(s.answer.first.at)}, ${s.answer.first.device}` : 'another door'}`
          : s.answer?.result === 'void_ticket'
            ? 'had been refunded'
            : 'is not known to the box office';
      item.textContent = `${s.seat}: let in here at ${time(s.scannedAt)}, ${why}.`;
      return item;
    }),
  );
}

// ---- one guest ----

function show(verdict: Verdict): void {
  const box = $('verdict');
  box.dataset.result = verdict.letIn ? 'in' : 'stop';
  $('verdict-word').textContent = verdict.letIn ? 'Let in' : 'Stop';
  $('verdict-seat').textContent = verdict.seat ?? '';
  $('verdict-why').textContent = verdict.letIn
    ? [verdict.checked === 'server' ? '' : 'Checked on this phone only.', verdict.note ?? ''].filter(Boolean).join(' ')
    : `${verdict.title}. ${verdict.detail}`;
  box.hidden = false;
  main.inert = true;
  $('next').focus();
  navigator.vibrate?.(verdict.letIn ? 60 : [200, 80, 200]);
}

const busy = () => checking || !list || !$('verdict').hidden;

/** One guest is standing there, so this does not wait long. */
async function refresh(): Promise<SavedList | undefined> {
  const id = list?.performanceId;
  const fresh = id && (await link.refreshList(id, 4_000));
  if (fresh && fresh.performanceId === list?.performanceId) list = fresh;
  return fresh || undefined;
}

async function handle(shown: Shown): Promise<void> {
  if (busy() || !list) return;
  checking = true;
  try {
    show(await check({ store, refresh, ask: link.ask, now: () => new Date(), time }, list, shown));
  } catch (error) {
    // Most likely the phone's storage is full or was cleared. Without it a second use cannot be noticed.
    show({ letIn: false, title: 'This phone cannot save the scan', detail: `Use another phone. ${(error as Error).message}` });
  } finally {
    checking = false;
    void showState();
    void link.sync();
  }
}

/**
 * The camera sees one ticket many times a second. It counts again after it has been out of view.
 * Only a ticket that was really checked is remembered: the next guest may hold theirs up early.
 */
function seen(code: string): void {
  const now = Date.now();
  if (code === handled.code && now - handled.at < 2_500) {
    handled.at = now;
    return;
  }
  if (busy()) return;
  handled = { code, at: now };
  void handle({ code });
}

$('next').addEventListener('click', () => {
  $('verdict').hidden = true;
  main.inert = false;
  $<HTMLInputElement>('number').value = '';
  if (!stopCamera) $('number').focus();
});
$('by-number').addEventListener('submit', (event) => {
  event.preventDefault();
  void handle({ number: $<HTMLInputElement>('number').value });
});
$('camera').addEventListener('click', async () => {
  const button = $<HTMLButtonElement>('camera');
  if (stopCamera) {
    stopCamera();
    stopCamera = undefined;
  } else {
    try {
      stopCamera = await startCamera($<HTMLVideoElement>('view'), seen);
      $('camera-problem').hidden = true;
    } catch {
      $('camera-problem').hidden = false;
    }
  }
  $('view').hidden = !stopCamera;
  button.textContent = stopCamera ? 'Turn the camera off' : 'Turn the camera on';
});

// ---- choosing the performance ----

async function open(chosen: SavedList): Promise<void> {
  list = chosen;
  await store.saveSetting('performance', chosen.performanceId);
  $('title').textContent = chosen.title;
  $('starts').textContent = `${formatTime(new Date(chosen.startsAt), chosen.timeZone)}${chosen.cancelled ? ', cancelled' : ''}`;
  $('setup').hidden = true;
  $('work').hidden = false;
  await showState();
}

async function fillChoices(): Promise<void> {
  const select = $<HTMLSelectElement>('performance');
  const saved = await store.lists();
  const offered =
    (await link.performances()) ??
    saved.map((l) => ({
      id: l.performanceId,
      title: l.title,
      when: `${new Date(l.startsAt).toLocaleDateString('en-GB', { timeZone: l.timeZone, weekday: 'short', day: 'numeric', month: 'short' })}, ${formatTime(new Date(l.startsAt), l.timeZone)} (saved)`,
    }));
  select.replaceChildren(...offered.map((p) => new Option(`${p.when}, ${p.title}`, p.id)));
  $('setup-problem').textContent = offered.length === 0 ? 'There is no connection and no saved list on this phone.' : '';
}

$('setup').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $<HTMLInputElement>('device').value.trim();
  if (!name) {
    $('setup-problem').textContent = 'Give this phone a name, for example the door it stands at.';
    $('device').focus();
    return;
  }
  device.name = name;
  await store.saveSetting('deviceName', device.name);
  const id = $<HTMLSelectElement>('performance').value;
  const fetched = (await link.refreshList(id)) ?? (await store.list(id));
  if (fetched) await open(fetched);
  else $('setup-problem').textContent = 'The list could not be fetched. Check the connection and try again.';
});
$('change').addEventListener('click', async () => {
  list = undefined;
  await store.saveSetting('performance', undefined);
  $('work').hidden = true;
  $('setup').hidden = false;
  await fillChoices();
});

$<HTMLFormElement>('log-out').addEventListener('submit', async (event) => {
  const form = event.currentTarget as HTMLFormElement;
  event.preventDefault();
  await link.sync();
  if ((await store.waiting()).length > 0) {
    $('link-text').textContent = 'Some scans have not been sent. Find a connection before you log out, or they stay on this phone.';
    return;
  }
  await store.forgetTickets();
  await caches?.delete('parterre-door');
  form.submit();
});

// ---- working without a connection ----

const own = (address: string) => {
  const url = new URL(address, location.href);
  return url.origin === location.origin && (url.pathname.startsWith('/_astro/') || url.pathname === '/icon.svg') ? [url.href] : [];
};
const linked = (page: Document) =>
  [...page.querySelectorAll('link[href], script[src]')].flatMap((e) => own((e.getAttribute('href') ?? e.getAttribute('src')) as string));

/**
 * Stores this page and everything it uses. The page goes last, so a stored page always has its files.
 * The names of the files contain a hash of their content. If the server's page names one that is not
 * loaded here, a new version has just been published. Then the stored copy stays as it is, whole, and
 * the next visit stores the new version.
 */
async function keepOffline(): Promise<void> {
  await navigator.serviceWorker.register('/door-sw.js', { scope: '/door' });
  await reader;
  const files = [...new Set([...linked(document), ...performance.getEntriesByType('resource').flatMap((r) => own(r.name))])];
  const page = await fetch('/door', { redirect: 'error' });
  if (!page.ok) throw new Error(`page answered ${page.status}`);
  const text = await page.clone().text();
  if (!linked(new DOMParser().parseFromString(text, 'text/html')).every((f) => files.includes(f)))
    throw new Error('this page is of another version');
  const cache = await caches.open('parterre-door');
  const missing: string[] = [];
  for (const url of files) if (!(await cache.match(url))) missing.push(url);
  await cache.addAll(missing);
  await cache.put('/door', page);
  for (const old of await cache.keys())
    if (old.url.includes('/_astro/') && !files.includes(old.url)) await cache.delete(old);
}

keepOffline().then(
  () => {
    $('offline-ready').textContent = 'This page also opens without a connection.';
    $('offline-ready').dataset.ready = 'yes';
  },
  async () => {
    const kept = await caches?.match('/door');
    $('offline-ready').textContent = kept
      ? 'Opened from this phone.'
      : 'This page is not saved on the phone yet. Keep it open, or reload it while there is a connection.';
  },
);

$<HTMLInputElement>('device').value = device.name;
const before = await store.setting<string>('performance');
const saved = before ? await store.list(before) : undefined;
if (saved && device.name) await open(saved);
else await fillChoices();

addEventListener('online', () => void link.sync());
setInterval(async () => {
  if ((await store.waiting()).length > 0) await link.sync();
}, 10_000);
setInterval(async () => {
  if (!list || checking) return;
  const fresh = await link.refreshList(list.performanceId);
  if (fresh && list && fresh.performanceId === list.performanceId) list = fresh;
  void showState();
}, 60_000);
if (list) {
  const fresh = await link.refreshList(list.performanceId);
  if (fresh) await open(fresh);
}
document.documentElement.dataset.door = 'ready';
