const CACHE_NAME = 'chanime-shell-v1';
const ASSETS = [
  'index.html',
  'browse.html',
  'anime.html',
  'schedule.html',
  'profile.html',
  'privacy.html',
  'terms.html',
  'dmca.html',
  'manifest.json',
  'favicon.svg',
  'css/style.css',
  'css/auth.css',
  'css/kv-player.css',
  'js/api.js',
  'js/auth.js',
  'js/anime.js',
  'js/browse.js',
  'js/home.js',
  'js/profile.js',
  'js/pwa.js',
  'assets/loading.gif'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
    ))
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  event.respondWith(
    caches.match(event.request).then(cachedResponse => {
      if (cachedResponse) return cachedResponse;
      return fetch(event.request).then(networkResponse => {
        if (!networkResponse || networkResponse.status !== 200 || networkResponse.type !== 'basic') {
          return networkResponse;
        }
        const responseClone = networkResponse.clone();
        caches.open(CACHE_NAME).then(cache => {
          cache.put(event.request, responseClone);
        });
        return networkResponse;
      }).catch(() => {
        return caches.match('index.html');
      });
    })
  );
});
