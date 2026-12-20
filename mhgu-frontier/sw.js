// Offline cache for the web app: every file is stored on install, then served from the cache (works with no
// internet). A new build has a new cache name, so the browser swaps to it the next time it's online.
const CACHE = 'mhgu-frontier-898382136499';
const FILES = ["./", "app.wasm", "icon-180.png", "icon-192.png", "icon-512.png", "index.html", "manifest.webmanifest", "shim.js", "wasm_exec.js", "worker.js"];

self.addEventListener('install', ev => {
  ev.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', ev => {
  const prefix = CACHE.split('-')[0] + '-';
  ev.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith(prefix) && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', ev => {
  if (ev.request.method !== 'GET') return;
  const url = new URL(ev.request.url);
  if (url.origin !== location.origin) return;
  ev.respondWith(caches.match(ev.request, { ignoreSearch: true }).then(hit => hit || fetch(ev.request)));
});
