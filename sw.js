/* Bandhub offline cache. Bump VERSION on every release. Big AI files are cached the first time they are used. */
const VERSION = 'bandhub2-v1';
const FILES = ['./', 'index.html', 'app.js', 'stretch.js', 'stretch-worklet.js', 'mic-worklet.js', 'dsp.js', 'drumhits.js', 'anal-worker.js', 'sep-worker.js', 'sep-core.js', 'cues.json', 'jam.json',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
  'fonts/archivo-latin-wdth-normal.woff2', 'fonts/inter-latin-wght-normal.woff2'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const ks = await caches.keys();
    // the AI model and runtime are kept across versions; everything else is refreshed
    await Promise.all(ks.filter((k) => k !== VERSION && k !== 'bandhub-ai').map((k) => caches.delete(k)));
    // pages still showing an older version reload into this one (a first visit is not reloaded)
    const old = await self.clients.matchAll({ type: 'window' });
    await self.clients.claim();
    for (const c of old) { try { c.navigate(c.url); } catch (err) {} }
  })());
});
self.addEventListener('fetch', (e) => {
  const req = e.request; if (req.method !== 'GET') return;
  const url = new URL(req.url); if (url.origin !== location.origin) return;
  if (req.mode === 'navigate') { e.respondWith(fetch(req).catch(() => caches.match('index.html'))); return; }
  const ai = /\/(ort|models)\//.test(url.pathname) || url.pathname.endsWith('demo.mp3');
  const store = ai ? 'bandhub-ai' : VERSION;
  e.respondWith(caches.open(store).then((c) => c.match(req, { ignoreSearch: true }).then((r) => r || fetch(req).then((res) => { if (res.ok && res.type === 'basic') c.put(req, res.clone()); return res; }))));
});
