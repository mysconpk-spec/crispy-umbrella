/* MYSCON service worker: lets phones install the app and open it quickly.
   Always tries the network first so a new version shows up straight away. */
const V = 'myscon-v17-7';
const SHELL = ['./', 'index.html', 'core.css', 'core.js', 'live.js', 'config.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/logo.png', 'mysapp.html', 'mysapp.webmanifest', 'icons/mysapp-192.png', 'icons/mysapp-512.png', 'icons/mysapp-maskable-512.png', 'icons/mysapp-96.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((r) => { const c = r.clone(); caches.open(V).then((x) => x.put(e.request, c)); return r; })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('index.html')))
  );
});

/* v17: notifications for groups and chats, like WhatsApp (they arrive even when MYSCON is closed) */
self.addEventListener('push', (e) => {
  let m = {}; try { m = e.data ? e.data.json() : {}; } catch (x) { m = { title: 'MYSCON', body: e.data ? e.data.text() : '' }; }
  try { if (m.badge != null && self.navigator && self.navigator.setAppBadge) self.navigator.setAppBadge(m.badge).catch(() => {}); } catch (x) {}   // the number on the MYSapp icon
  e.waitUntil(self.registration.showNotification(m.title || 'MYSCON', { body: m.body || '', tag: m.tag || 'myscon', renotify: true,
    icon: 'icons/mysapp-192.png', badge: 'icons/mysapp-96.png', data: { url: m.url || './' }, vibrate: [120, 60, 120] }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close(); const url = (e.notification.data && e.notification.data.url) || './';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    const c = cs.find((x) => x.url.startsWith(self.registration.scope));
    if (c) { c.postMessage({ open: url }); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
