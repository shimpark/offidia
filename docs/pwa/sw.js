// offidia PWA 서비스 워커. tools/build-pwa.mjs 가 __BUILD_HASH__ 를 _site/index.html 의 sha256 앞 12자로 바꿔 _site/ 에 복사한다.
// - 문서(navigate · index.html · ./): Network-first, 실패하면 캐시된 ./ 로 오프라인 실행
// - 그 밖의 같은 출처 정적 파일(매니페스트 · 아이콘 · privacy.html): Cache-first
// - 외부 출처(Google Drive, OneDrive, GitHub, Nostr, AI API 등)는 가로채지 않는다.
// - Web Push: push → showNotification, notificationclick → 같은 origin URL 만 열기(외부 URL 은 '/' 로 대체)
const CACHE_NAME = 'offidia-pwa-__BUILD_HASH__';
const PRECACHE = [
  './',
  './manifest.webmanifest',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png'
];
const PUSH_DEFAULT_TITLE = 'offidia';

// 알림 클릭 목적지를 같은 origin 의 http(s) URL 로만 제한한다. 그 밖은 '/' 로 대체.
function pushTargetUrl(rawUrl) {
  const fallback = new URL('/', self.location.origin).href;
  try {
    const candidate = new URL(typeof rawUrl === 'string' && rawUrl ? rawUrl : '/', self.location.origin);
    if (candidate.origin !== self.location.origin) return fallback;
    if (candidate.protocol !== 'https:' && candidate.protocol !== 'http:') return fallback;
    return candidate.href;
  } catch (e) {
    return fallback;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        PRECACHE.map((url) =>
          fetch(new Request(url, { cache: 'reload' }))
            .then((res) => {
              if (res && (res.ok || res.type === 'opaque')) return cache.put(url, res);
            })
            .catch(() => {})
        )
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.indexOf('offidia-pwa-') === 0 && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  const path = url.pathname;
  const isNavigation =
    req.mode === 'navigate' ||
    path === '/' ||
    path.endsWith('/index.html') ||
    path.endsWith('/');

  if (isNavigation) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./', copy)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match('./', { ignoreSearch: true }).then((cached) => cached || Response.error())
        )
    );
    return;
  }

  const isStatic =
    path.endsWith('/manifest.webmanifest') ||
    path.endsWith('/privacy.html') ||
    /\/icon-[^/]+\.png$/.test(path);
  if (!isStatic) return;

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      });
    })
  );
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (e) {
    try {
      payload = { body: event.data ? event.data.text() : '' };
    } catch (e2) {
      payload = {};
    }
  }
  if (!payload || typeof payload !== 'object') payload = {};

  const title =
    typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : PUSH_DEFAULT_TITLE;
  const body = typeof payload.body === 'string' ? payload.body : '';
  const tag = typeof payload.tag === 'string' && payload.tag.trim() ? payload.tag.trim() : undefined;
  const options = {
    body,
    icon: './icon-192.png',
    badge: './icon-192.png',
    tag,
    data: { url: pushTargetUrl(payload.url) }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  const notification = event.notification;
  const target = pushTargetUrl(notification && notification.data ? notification.data.url : '/');
  if (notification && typeof notification.close === 'function') notification.close();

  event.waitUntil(
    Promise.resolve()
      .then(() => (self.clients && self.clients.matchAll ? self.clients.matchAll({ type: 'window', includeUncontrolled: true }) : []))
      .then((clientList) => {
        const list = clientList || [];
        for (const client of list) {
          let sameOrigin = false;
          try { sameOrigin = new URL(client.url).origin === self.location.origin; } catch (e) { sameOrigin = false; }
          if (!sameOrigin) continue;
          if (typeof client.navigate === 'function' && client.url !== target) {
            try {
              const nav = client.navigate(target);
              if (nav && typeof nav.catch === 'function') nav.catch(() => {});
            } catch (e) {}
          }
          if (typeof client.focus === 'function') {
            client.focus();
            return;
          }
        }
        if (self.clients && typeof self.clients.openWindow === 'function') {
          return self.clients.openWindow(target);
        }
      })
  );
});
