/* MYSCON service worker: lets phones install the app and open it at once, with or without internet.
   The app's files are kept on the phone and opened from there straight away (no waiting for the network).
   A new version is downloaded in the background when it is published; the next opening uses it.
   (The publishing step sets V to a new value for every release, so phones always notice a new version.) */
const V = 'myscon-v17-8';
const SHELL = ['./', 'index.html', 'core.css', 'core.js', 'live.js', 'config.js', 'supabase.min.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/logo.png', 'mysapp.html', 'mysapp.webmanifest', 'icons/mysapp-192.png', 'icons/mysapp-512.png', 'icons/mysapp-maskable-512.png', 'icons/mysapp-96.png'];
const FONTS = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//;
self.addEventListener('install', (e) => {
  // every file fresh from the server (not the browser's own copy), so one version never mixes with another
  e.waitUntil(caches.open(V).then((c) => Promise.all(SHELL.map((f) => fetch(new Request(f, { cache: 'reload' })).then(clean).then((r) => { if (r.ok) return c.put(f, r); }).catch(() => {})))));
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V && k !== 'myscon-fonts').map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// Cloudflare shortens addresses (mysapp.html → mysapp, index.html → /). A page saved after such a redirect is refused by the
// browser when it opens the app, so it is saved as a plain copy without the redirect.
const clean = (r) => (r && r.redirected ? r.blob().then((b) => new Response(b, { status: 200, statusText: 'OK', headers: r.headers })) : r);
const fromNet = (req, keep) => fetch(req).then((r) => { if (r.ok && keep) { const c = r.clone(); caches.open(keep).then((x) => x.put(req, c)); } return r; });
self.addEventListener('fetch', (e) => {
  const req = e.request;
  // a file shared to MYSapp from another app (Android Share menu): keep it for the app, then open MYSapp to choose the chat
  if (req.method === 'POST' && new URL(req.url).searchParams.has('share')) {
    e.respondWith((async () => {
      let n = 0;
      try {
        const fd = await req.formData(); const c = await caches.open('myscon-share');
        for (const k of await c.keys()) await c.delete(k);
        for (const f of fd.getAll('files')) {
          if (!f || typeof f === 'string' || !f.size) continue;
          await c.put('./__share/' + n, new Response(f, { headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || 'file') } })); n++;
        }
        const txt = [fd.get('title'), fd.get('text'), fd.get('url')].filter((x) => x && typeof x === 'string').join(' ').trim();
        if (txt) await c.put('./__share/text', new Response(txt));
      } catch (x) {}
      return Response.redirect('./mysapp.html?shared=' + n, 303);
    })());
    return;
  }
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (FONTS.test(req.url)) {   // the letters' style: kept once, then never waited for
    e.respondWith(caches.open('myscon-fonts').then((c) => c.match(req).then((hit) => hit || fetch(req).then((r) => { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; }))).catch(() => new Response('', { headers: { 'Content-Type': 'text/css' } })));
    return;
  }
  if (u.origin !== location.origin) return;   // Supabase (data, logins, files) always goes to the internet
  if (u.pathname.endsWith('/sw.js')) return;
  if (req.mode === 'navigate') {   // opening MYSapp / MYSCON: the saved page at once, even with ?g=… from a notification
    const page = /\/mysapp(\.html)?$/.test(u.pathname) ? 'mysapp.html' : /\/(index(\.html)?)?$/.test(u.pathname) ? 'index.html' : null;
    if (!page) return;   // any other page: straight from the internet
    e.respondWith(caches.open(V).then((c) => c.match(page)).then((hit) => (hit && !hit.redirected ? hit : fetch(req))).catch(() => fetch(req)));
    return;
  }
  e.respondWith(caches.open(V).then((c) => c.match(req, { ignoreSearch: true })).then((hit) => hit || fromNet(req, V).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || Response.error()))));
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
