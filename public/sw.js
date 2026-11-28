// Hybrid Scribe app-shell cache.
//
// Goal: a reload with no network still renders the UI and the Firestore
// IndexedDB cache, so saved notes stay readable in the field. AI calls still
// need the cloud unless the on-device model is available; this worker only
// caches the static shell, never API traffic.

const CACHE = 'hybrid-scribe-v1';
const SHELL = '/';
const ASSET_RE = /\/assets\/[^"')\s]+/g;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const response = await fetch(SHELL, { cache: 'reload' });
        if (!response.ok) return;
        const html = await response.clone().text();
        const cache = await caches.open(CACHE);
        await cache.put(SHELL, response.clone());
        await cache.put('/index.html', response.clone());
        const assets = [...new Set(html.match(ASSET_RE) || [])];
        await Promise.all(
          assets.map(async (url) => {
            try {
              const asset = await fetch(url, { cache: 'reload' });
              if (asset.ok) await cache.put(url, asset);
            } catch {
              // A missing hashed asset must not block the install.
            }
          }),
        );
      } finally {
        await self.skipWaiting();
      }
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key.startsWith('hybrid-scribe-') && key !== CACHE).map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Navigations: network first so a deploy is picked up immediately, cache
  // fallback so an offline reload still boots the app.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          if (fresh.ok) {
            const cache = await caches.open(CACHE);
            await cache.put(SHELL, fresh.clone());
            return fresh;
          }
          throw new Error(`HTTP ${fresh.status}`);
        } catch {
          const cache = await caches.open(CACHE);
          return (await cache.match(SHELL)) || (await cache.match('/index.html')) || Response.error();
        }
      })(),
    );
    return;
  }

  // Hashed Vite assets are immutable: cache first, then network.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const hit = await cache.match(request);
        if (hit) return hit;
        const fresh = await fetch(request);
        if (fresh.ok) await cache.put(request, fresh.clone());
        return fresh;
      })(),
    );
  }
});
