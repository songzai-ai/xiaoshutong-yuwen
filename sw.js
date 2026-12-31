/* ==========================================================================
 * PWA Service Worker — 离线优先缓存（断网也能秒开全部课程与工具）
 * ========================================================================== */
const CACHE_NAME = 'yw-workbench-v3.0.0';
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icon.svg',
  './css/styles.css?v=3.0.0',
  './data/curriculum.js?v=3.0.0',
  './data/hanzi_strokes.js?v=3.0.0',
  './data/char_dict.js?v=3.0.0',
  './js/opqueue.js?v=3.0.0',
  './js/storage.js?v=3.0.0',
  './js/sync.js?v=3.0.0',
  './js/pronunciation-dict.js?v=3.0.0',
  './js/audio-cache.js?v=3.0.0',
  './js/audio-player.js?v=3.0.0',
  './js/speech.js?v=3.0.0',
  './js/tianzi.js?v=3.0.0',
  './js/app.js?v=3.0.0'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // 跳过云同步外部 API 请求，只缓存本站静态资源
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});
