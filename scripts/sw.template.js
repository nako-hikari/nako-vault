const VERSION = '__VERSION__';
const PRECACHE = __PRECACHE__;
const EXTERNAL = __EXTERNAL__;
const PRE = 'vault-pre-' + VERSION;
const EXT = 'vault-ext-v1';

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const pre = await caches.open(PRE);
    await Promise.all(PRECACHE.map(async url => {
      const res = await fetch(url, { cache: 'reload' });
      if (!res.ok) throw new Error('Precache failed: ' + url + ' ' + res.status);
      await pre.put(url, res);
    }));
    const ext = await caches.open(EXT);
    await Promise.allSettled(EXTERNAL.map(async url => {
      if (await ext.match(url, { ignoreVary: true })) return;
      const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
      if (res.ok) await ext.put(url, res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('vault-pre-') && name !== PRE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  event.respondWith(url.origin === location.origin ? local(req) : crossOrigin(req));
});

async function local(req) {
  const pre = await caches.open(PRE);
  let hit = await pre.match(req, { ignoreSearch: true, ignoreVary: true });
  if (hit) return hit;
  if (req.mode === 'navigate') {
    hit = await pre.match('/index.html');
    if (hit) return hit;
  }
  try {
    return await fetch(req);
  } catch (err) {
    return new Response('Offline', { status: 503, statusText: 'Offline' });
  }
}

async function crossOrigin(req) {
  const ext = await caches.open(EXT);
  const hit = await ext.match(req.url, { ignoreVary: true });
  if (hit) return hit;
  try {
    const res = await fetch(req.url, { mode: 'cors', credentials: 'omit' });
    if (res.ok) ext.put(req.url, res.clone());
    return res;
  } catch (err) {
    try {
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') ext.put(req.url, res.clone());
      return res;
    } catch (err2) {
      return new Response('', { status: 504, statusText: 'Offline' });
    }
  }
}
