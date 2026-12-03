/* global VERSION, ASSETS */
const prefix = `flight-tracker:${self.registration.scope}:`;
const cacheName = prefix + VERSION;
const entry = new URL('./', self.registration.scope).href;
const shell = new Set(ASSETS.map((asset) => new URL(asset, entry).href));

self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(cacheName).then((cache) =>
        cache.addAll([...shell].map((url) => new Request(url, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        for (const key of await caches.keys()) {
            if (key.startsWith(prefix) && key !== cacheName) await caches.delete(key);
        }
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', (event) => {
    const { request } = event;
    if (request.method !== 'GET') return;
    if (request.mode === 'navigate') {
        const url = new URL(request.url);
        if (url.origin + url.pathname !== entry && url.origin + url.pathname !== new URL('index.html', entry).href) return;
        event.respondWith(caches.open(cacheName).then(async (cache) =>
            (await cache.match(entry)) || fetch(request)));
    } else if (shell.has(request.url)) {
        event.respondWith(caches.open(cacheName).then(async (cache) =>
            (await cache.match(request)) || fetch(request)));
    }
});
