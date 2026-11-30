/* SONORA service worker — app-shell cache only.
   Caches: HTML/CSS/JS/manifest/icons. Never caches audio
   (/media/*, audio/*, object URLs), admin responses, or any
   /api/* response body beyond the manifest fallback below.
   Media requests are explicitly passed through untouched so
   HTTP Range / partial responses keep working. */
'use strict';
var CACHE_PREFIX = 'sonora-';
var CACHE = CACHE_PREFIX + 'shell-v1';
/* Only caches SONORA owns (CACHE_PREFIX) may be cleaned up.
   Cache Storage is shared per origin, so unrelated caches
   must never be deleted by this worker. */
function ownedCacheKeys(keys, current) {
  return (keys || []).filter(function (k) {
    return k !== current && k.indexOf(CACHE_PREFIX) === 0;
  });
}
var SHELL = [
  './', './index.html', './manifest.webmanifest',
  './css/styles.css', './css/fixes.css', './css/eq.css',
  './js/data.js', './js/dsp.js', './js/eq.js', './js/id3.js', './js/app.js',
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png'
];
self.addEventListener('install', function (event) {
  event.waitUntil(caches.open(CACHE).then(function (cache) {
    return cache.addAll(SHELL);
  }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(ownedCacheKeys(keys, CACHE).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
function isMediaRequest(url) {
  return url.pathname.indexOf('/media/') >= 0 ||
    url.pathname.indexOf('/audio/') >= 0 ||
    /\.(mp3|m4a|ogg|opus|flac|wav|aac)$/i.test(url.pathname);
}
function isAdminRequest(url) {
  return url.pathname.indexOf('/admin') >= 0 || url.pathname.indexOf('/api/admin/') >= 0;
}
function isShellRequest(url) {
  var base = (typeof self !== 'undefined' && self.registration && self.registration.scope) ||
    (typeof self !== 'undefined' && self.location && self.location.href) || '/';
  return SHELL.some(function (entry) {
    try { return new URL(entry, base).pathname === url.pathname; } catch (e) { return false; }
  });
}
self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  /* Same-origin only. Cross-origin fonts/images pass through. */
  if (url.origin !== self.location.origin) return;
  /* Never intercept media (Range-safe) or admin traffic. */
  if (isMediaRequest(url) || isAdminRequest(url)) return;
  /* Catalog API: network-first; on failure fall back to the
     static manifest, which the player already treats as the
     offline fallback. Never serve a stale catalog silently
     as if it were fresh — the player re-renders only on a
     non-empty result. */
  if (url.pathname.endsWith('/api/manifest.json')) {
    event.respondWith(fetch(req).catch(function () {
      return fetch('audio/manifest.json').catch(function () { return new Response('{"tracks":[]}', { headers: { 'content-type': 'application/json' } }); });
    }));
    return;
  }
  /* Only shell-listed URLs may use the cache. Any other
     same-origin GET passes through to the network and is
     never cached. */
  if (!isShellRequest(url)) return;
  /* App shell: cache-first with network update in background. */
  event.respondWith(caches.match(req, { ignoreSearch: true }).then(function (cached) {
    var network = fetch(req).then(function (res) {
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
      }
      return res;
    }).catch(function () { return cached; });
    return cached || network;
  }));
});
