// partEB player: offline support.
// App files: network first (always fresh when online), cache as fallback.
// Library (info, manifest): network first, cache as fallback.
// PDFs: cache first. Their URL carries the file checksum (&v=), so a changed PDF is a new URL.
const SHELL = 'partEB-shell';
const DATA = 'partEB-data';
const PDFS = 'partEB-pdfs';
const SHELL_FILES = ['./', './index.html', './style.css', './player.js', './resolve.js', './icon.svg', './manifest.webmanifest',
  '../js/model.js', '../js/storage.js', './vendor/pdfjs/pdf.min.mjs', './vendor/pdfjs/pdf.worker.min.mjs'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: cacheName === SHELL });
    if (!hit) throw err;
    // Tell the page this came from the device, not the server (the server is unreachable).
    const headers = new Headers(hit.headers);
    headers.set('X-partEB-Offline', '1');
    return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
  }
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.endsWith('/api.php')) {
    const a = url.searchParams.get('a');
    if (a === 'pdf') e.respondWith(cacheFirst(req, PDFS));
    else if (a === 'info' || (a === 'read' && url.searchParams.get('f') === 'manifest.json')) e.respondWith(networkFirst(req, DATA));
    return;
  }
  e.respondWith(networkFirst(req, SHELL));
});
