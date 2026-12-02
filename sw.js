/**
 * Service Worker for heroox — NSR GeoAI 24x7
 * Caches app shell locally for instant offline startup on Android/Desktop,
 * caches map tiles/CDN libs opportunistically, and skips dynamic AI/geocode APIs.
 */

const SHELL_CACHE = 'heroox-nsr-geoai-shell-v1';
const RUNTIME_CACHE = 'heroox-nsr-geoai-runtime-v1';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './workers/ticker-worker.js',
  './js/db.js',
  './js/geo.js',
  './js/alarms.js',
  './js/export.js',
  './js/gemini.js',
  './js/app.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

const BYPASS_HOSTS = [
  'generativelanguage.googleapis.com',
  'nominatim.openstreetmap.org',
  'script.google.com',
  'script.googleusercontent.com'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(APP_SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== SHELL_CACHE && key !== RUNTIME_CACHE)
          .map((oldKey) => caches.delete(oldKey))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (BYPASS_HOSTS.some((host) => url.hostname.includes(host))) return;

  // Same-origin app shell: network-first for fresh code updates, cache fallback when offline.
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(request)
        .then((networkRes) => {
          if (networkRes && networkRes.ok) {
            const copy = networkRes.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
          }
          return networkRes;
        })
        .catch(async () => {
          const cached = await caches.match(request);
          if (cached) return cached;
          if (request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('Offline resource unavailable', {
            status: 503,
            statusText: 'Offline'
          });
        })
    );
    return;
  }

  // External CDN libs & map tiles: stale-while-revalidate when online, cached fallback offline.
  event.respondWith(
    caches.open(RUNTIME_CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      const fetchPromise = fetch(request)
        .then((networkRes) => {
          if (networkRes && (networkRes.ok || networkRes.type === 'opaque')) {
            cache.put(request, networkRes.clone());
          }
          return networkRes;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(fetchPromise);
        return cached;
      }
      const networkRes = await fetchPromise;
      if (networkRes) return networkRes;
      return new Response('', { status: 504, statusText: 'Offline tile unavailable' });
    })
  );
});
