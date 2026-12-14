const CACHE_VERSION = 'pos-system-shell-v18';
const PRECACHE_ASSETS = [
  '/',
  '/offline.html',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/vendor/supabase.js',
  '/js/app.js',
  '/js/customer-display.js',
  '/js/printer.js',
  '/js/receipt.js',
  '/js/utils.js',
];

const STATIC_CACHEABLE_PREFIXES = ['/js/', '/icons/', '/vendor/'];
const STATIC_CACHEABLE_EXACT = new Set([
  '/offline.html',
  '/manifest.webmanifest',
  '/manifest.json',
  '/icon.svg',
  '/vendor/supabase.js',
]);

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) =>
        Promise.all(
          PRECACHE_ASSETS.map((assetUrl) =>
            cache.add(new Request(assetUrl, { cache: 'reload' })).catch(() => null)
          )
        )
      )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_VERSION)
            .map((staleKey) => caches.delete(staleKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function isStaticAssetPath(pathname) {
  if (STATIC_CACHEABLE_EXACT.has(pathname)) return true;
  return STATIC_CACHEABLE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Never intercept non-GET requests (checkout, login, mutations)
  if (request.method !== 'GET') {
    return;
  }

  const url = new URL(request.url);

  // Only handle same-origin HTTP(S) requests
  if (url.origin !== self.location.origin) {
    return;
  }

  // SECURITY & FRESHNESS: Biarkan request /api/* dan /ws/* ditangani langsung oleh browser
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) {
    return;
  }

  // Navigation requests: Network-First (no-store), fall back to offline.html when offline
  if (request.mode === 'navigate') {
    const navCacheKey = url.pathname.startsWith('/customer-display') ? '/customer-display' : '/';
    event.respondWith(
      fetch(new Request(request, { cache: 'no-store' }))
        .then((networkResponse) => {
          if (networkResponse && networkResponse.ok) {
            const copy = networkResponse.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(navCacheKey, copy)).catch(() => {});
          }
          return networkResponse;
        })
        .catch(async () => {
          const offlinePage = await caches.match('/offline.html');
          if (offlinePage) return offlinePage;
          return new Response('Offline — koneksi internet diperlukan.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        })
    );
    return;
  }

  // Static app shell assets (/js/*, /icons/*, manifest, svg):
  // Network-First (no-store) for JS modules so updates arrive immediately; Cache-First for icons/manifest
  if (isStaticAssetPath(url.pathname)) {
    if (url.pathname.startsWith('/js/')) {
      event.respondWith(
        fetch(new Request(request, { cache: 'no-store' }))
          .then((networkResponse) => {
            if (networkResponse && networkResponse.ok) {
              const copy = networkResponse.clone();
              caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy)).catch(() => {});
            }
            return networkResponse;
          })
          .catch(() => caches.match(request))
      );
      return;
    }

    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((networkResponse) => {
          if (networkResponse && networkResponse.ok) {
            const copy = networkResponse.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return networkResponse;
        });
      })
    );
  }
});
