/* bandhub offline cache. Bump VERSION on every release. */
const VERSION = 'bandhub-v4';
const FILES = ['./', 'index.html', 'app.js', 'i18n.js', 'stretch.js', 'stretch-worklet.js', 'mic-worklet.js', 'dsp.js', 'worker.js', 'demo.mp3', 'demo-map.json', 'cues.json', 'jam.json',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
  'fonts/archivo-latin-wdth-normal.woff2', 'fonts/inter-latin-wght-normal.woff2'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const req = e.request; if (req.method !== 'GET') return;
  const url = new URL(req.url); if (url.origin !== location.origin) return;
  if (req.mode === 'navigate') { e.respondWith(caches.match('index.html').then((r) => r || fetch(req))); return; }
  e.respondWith(caches.match(req, { ignoreSearch: true }).then((r) => r || fetch(req).then((res) => { if (res.ok && res.type === 'basic') { const cp = res.clone(); caches.open(VERSION).then((c) => c.put(req, cp)); } return res; })));
});
