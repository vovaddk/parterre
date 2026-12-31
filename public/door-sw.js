/*
 * Lets the door page open without a connection. The page itself fills the cache
 * (see src/client/door/app.ts): first its files, then the page, so what is
 * stored always fits together. This worker only reads it.
 */
const CACHE = 'parterre-door';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

const stored = async (key) => (await caches.open(CACHE)).match(key);

async function page(request) {
  try {
    const response = await Promise.race([
      fetch(request),
      new Promise((_, reject) => setTimeout(reject, 3000, new Error('slow'))),
    ]);
    if (response.status < 500) return response;
  } catch {
    // no connection, or a very slow one
  }
  return (await stored('/door')) ?? Response.error();
}

async function file(request) {
  return (await stored(request)) ?? fetch(request);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin) return;
  if (request.mode === 'navigate' && url.pathname === '/door') event.respondWith(page(request));
  else if (url.pathname.startsWith('/_astro/') || url.pathname === '/icon.svg') event.respondWith(file(request));
});
