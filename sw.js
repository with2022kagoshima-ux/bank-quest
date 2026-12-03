// 画面ファイルだけをキャッシュする(データ通信は一切キャッシュしない)。
// ネット優先: 更新はすぐ反映され、電波が無いときは前回の画面を出す。
const CACHE = 'withi-money-v109';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'api.js', 'air.js', 'rules.js', 'square.js', 'story.js', 'snsmk.js', 'square-pattern.jpg', 'config.js', 'manifest.webmanifest', 'icon.svg'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(m => m || caches.match('index.html'))));
});
