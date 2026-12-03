/* Pulse service worker.
 * - App shell (index.html) and hashed assets: cache-first, so the app opens instantly and offline. The
 *   assets the shell references (scripts, stylesheet, fonts) are stored at install time, so the very next
 *   visit is served from the cache rather than re-validated against the host every ten minutes.
 * - Snapshot JSON (data/**): network-first with a short timeout, falling back to the last copy, so the
 *   reader always sees the freshest page the network allows and the previous snapshot when it does not.
 * - Publisher images and anything cross-origin are never cached: nothing of theirs is stored beyond the feed.
 * - Follow alerts (opt-in, only with "Remember on this device"): the page stores the reader's follows in the
 *   `pulse-alerts` cache; periodic background sync (installed Chromium apps) or an open tab asks this worker to
 *   read the published search index and show one notification for new matching headlines. Nothing leaves the device.
 */
const VERSION = 'pulse-v2';
const SHELL = `${VERSION}-shell`;
const ASSETS = `${VERSION}-assets`;
const DATA = `${VERSION}-data`;
const BASE = new URL('./', self.location).pathname;
const DATA_TIMEOUT_MS = 4000;
const DATA_MAX_ENTRIES = 120;
const ALERTS = 'pulse-alerts';
const ALERTS_CONFIG = `${BASE}__pulse/alerts-config`;
const ALERTS_STATE = `${BASE}__pulse/alerts-state`;
const ALERTS_NOTIFIED_CAP = 300;

importScripts(`${BASE}alerts.js`);

/** Scripts, stylesheets and fonts named by the shell's <head>: same-origin, under assets/. */
function assetUrls(html) {
  const out = new Set();
  for (const m of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const u = new URL(m[1], self.location.origin);
    if (u.origin === self.location.origin && u.pathname.startsWith(`${BASE}assets/`)) out.add(u.pathname);
  }
  return [...out];
}

async function precache() {
  const shell = await caches.open(SHELL);
  const res = await fetch(BASE, { cache: 'no-cache' });
  if (!res.ok) return;
  const html = await res.clone().text();
  await shell.put(BASE, res);
  await shell.addAll([`${BASE}manifest.webmanifest`, `${BASE}icons/icon.svg`, `${BASE}icons/apple-touch-icon.png`]).catch(() => undefined);
  const assets = await caches.open(ASSETS);
  await Promise.all(assetUrls(html).map((u) => assets.match(u).then((hit) => hit || assets.add(u).catch(() => undefined))));
}

// The new worker waits after installing. The page shows an "update ready" prompt and sends SKIP_WAITING when
// the reader asks for it, so a new version never swaps in underneath someone who is mid-article.
self.addEventListener('install', (event) => {
  event.waitUntil(precache().catch(() => undefined));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !k.startsWith(VERSION) && k !== ALERTS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
  if (event.data === 'CHECK_ALERTS') event.waitUntil(checkAlerts().catch(() => undefined));
});

async function readJson(cache, key) {
  const hit = await cache.match(key);
  if (!hit) return undefined;
  try {
    return await hit.json();
  } catch {
    return undefined;
  }
}

/** One pass: new headlines matching the reader's follows since the last check, as a single notification. */
async function checkAlerts() {
  const cache = await caches.open(ALERTS);
  const config = await readJson(cache, ALERTS_CONFIG);
  if (!config || !config.enabled || !Array.isArray(config.follows) || !config.follows.length) return;
  if (self.Notification && Notification.permission !== 'granted') return;
  const state = (await readJson(cache, ALERTS_STATE)) || {};
  const since = Math.max(Date.parse(config.enabledAt) || 0, state.lastChecked || 0);
  const res = await fetch(config.indexUrl, { cache: 'no-cache' });
  if (!res.ok) return;
  const index = await res.json();
  const notified = new Set(state.notified || []);
  const hits = self.PulseAlerts.matchRows(index.rows || [], config.follows, since, notified);
  const now = Date.now();
  for (const h of hits) notified.add(h.id);
  await cache.put(ALERTS_STATE, new Response(JSON.stringify({ lastChecked: now, notified: [...notified].slice(-ALERTS_NOTIFIED_CAP) }), { headers: { 'Content-Type': 'application/json' } }));
  if (!hits.length) return;
  const first = hits[0];
  const reasons = [...new Set(hits.map((h) => h.reason))];
  const title = hits.length === 1 ? `New on ${first.reason}` : `${hits.length} new stories you follow`;
  const body = hits.length === 1 ? `${first.title} (${first.source})` : `${first.title} (${first.source})
Also: ${reasons.slice(0, 3).join(', ')}`;
  await self.registration.showNotification(title, {
    body,
    tag: 'pulse-follows',
    renotify: true,
    icon: `${BASE}icons/icon-192.png`,
    badge: `${BASE}icons/icon-192.png`,
    data: { url: config.openUrl || BASE },
  });
}

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'pulse-alerts') event.waitUntil(checkAlerts().catch(() => undefined));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || BASE, self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) if ('focus' in c && new URL(c.url).origin === url.origin) return c.navigate(url.href).then((w) => (w || c).focus());
      return self.clients.openWindow(url.href);
    }),
  );
});

const sameOrigin = (url) => url.origin === self.location.origin;

async function networkFirstData(request) {
  const cache = await caches.open(DATA);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DATA_TIMEOUT_MS);
  try {
    const res = await fetch(request, { signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) {
      await cache.put(request, res.clone());
      trimCache(cache, DATA_MAX_ENTRIES);
    }
    return res;
  } catch {
    clearTimeout(timer);
    const cached = await cache.match(request);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set('X-Pulse-Offline', '1');
      return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
    }
    return new Response(JSON.stringify({ error: 'offline' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) cache.put(request, res.clone());
  return res;
}

/**
 * Navigations: network first so a new deployment's shell (and the hashed assets it names) is picked up at
 * once; the cached shell only when the network fails. A fresh shell also tops up the asset cache in the
 * background, so hashed files from the new build are stored before they are next needed offline.
 */
async function shell(request) {
  const cache = await caches.open(SHELL);
  try {
    const res = await fetch(request);
    if (res.ok) {
      cache.put(BASE, res.clone());
      res
        .clone()
        .text()
        .then((html) => caches.open(ASSETS).then((assets) => Promise.all(assetUrls(html).map((u) => assets.match(u).then((hit) => hit || assets.add(u).catch(() => undefined))))))
        .catch(() => undefined);
    }
    return res;
  } catch {
    return (await cache.match(BASE)) || (await cache.match(request)) || Response.error();
  }
}

async function trimCache(cache, max) {
  const keys = await cache.keys();
  if (keys.length <= max) return;
  for (const k of keys.slice(0, keys.length - max)) await cache.delete(k);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (!sameOrigin(url)) return; // publisher CDNs, YouTube, favicons: straight to network, never stored
  if (request.mode === 'navigate') {
    event.respondWith(shell(request));
    return;
  }
  if (url.pathname.startsWith(`${BASE}data/`)) {
    event.respondWith(networkFirstData(request));
    return;
  }
  if (url.pathname.startsWith(`${BASE}assets/`) || /\.(svg|woff2|webmanifest)$/.test(url.pathname)) {
    event.respondWith(cacheFirst(request, ASSETS));
  }
});
