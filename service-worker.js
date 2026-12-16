const CACHE = 'vault-shell-v2';
const EXT = 'vault-ext-v1';
const REQUIRED = ['/index.html'];
const OPTIONAL = [
  '/',
  '/manifest.json',
  '/icon.png',
  '/builder.html',
  '/vault.json',
  '/vault.enc',
  '/css/nako.css'
];
const EXTERNAL = [
  'https://cdn.jsdelivr.net/gh/nako-hikari/assets@main/css/nako.css',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/close.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/folder.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/github.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/kofi.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/moon.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/refresh.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/search.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/sort.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/star.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/sun.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/tiktok.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/tools.png',
  'https://raw.githubusercontent.com/nako-hikari/assets/main/ui/youtube.png'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const grab = async url => {
      const res = await fetch(url, { cache: 'reload' });
      if (!res.ok) throw new Error(url + ' ' + res.status);
      await cache.put(url, res);
    };
    await Promise.all(REQUIRED.map(grab));
    await Promise.allSettled(OPTIONAL.map(grab));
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
      if (name.startsWith('vault-shell-') && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.origin === location.origin) event.respondWith(local(event));
  else event.respondWith(crossOrigin(req));
});

async function notify(path) {
  for (const client of await self.clients.matchAll()) client.postMessage({ url: path });
}

async function differs(a, b) {
  const ea = a.headers.get('etag');
  const eb = b.headers.get('etag');
  if (ea || eb) return ea !== eb;
  const [x, y] = await Promise.all([a.clone().arrayBuffer(), b.clone().arrayBuffer()]);
  if (x.byteLength !== y.byteLength) return true;
  const u = new Uint8Array(x);
  const v = new Uint8Array(y);
  for (let i = 0; i < u.length; i++) if (u[i] !== v[i]) return true;
  return false;
}

async function refresh(req, cached) {
  try {
    const res = await fetch(req.url, { cache: 'no-cache' });
    if (!res.ok) return null;
    const changed = cached ? await differs(cached, res.clone()) : false;
    const cache = await caches.open(CACHE);
    await cache.put(req.url, res.clone());
    if (changed) await notify(new URL(req.url).pathname);
    return res;
  } catch (err) {
    return null;
  }
}

async function local(event) {
  const req = event.request;
  const cache = await caches.open(CACHE);
  const wantsFresh = req.cache === 'reload' || req.cache === 'no-store';
  const cached = await cache.match(req.url, { ignoreSearch: true, ignoreVary: true });

  if (wantsFresh) {
    const fresh = await refresh(req, null);
    if (fresh) return fresh;
    if (cached) return cached;
    return new Response('Offline', { status: 503, statusText: 'Offline' });
  }
  if (cached) {
    event.waitUntil(refresh(req, cached.clone()));
    return cached;
  }
  if (req.mode === 'navigate') {
    const shell = await cache.match('/index.html');
    if (shell) return shell;
  }
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req.url, res.clone());
    return res;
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
