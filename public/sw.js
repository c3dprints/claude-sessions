'use strict';
// Lets a phone install Claude Sessions as an app, and shows its notifications. Nothing is
// cached: sessions are live, so every request goes to the PC as usual.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px system-ui;background:#0f1115;color:#e8eaef;padding:24px">' +
    '<h2>Can not reach your PC</h2><p>Check that Tailscale is connected on this phone and that the PC is on, then pull down to try again.</p>',
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});

// A chat finished or needs you (sent by the PC, encrypted for this phone only).
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { /* not ours */ }
  e.waitUntil(self.registration.showNotification(d.title || 'Claude Sessions', {
    body: d.body || '', tag: d.tag || 'claude-sessions', renotify: true,
    icon: '/icon-192.png', badge: '/icon-192.png', data: { url: d.url || '/' },
  }));
});

// Tapping it opens the app on that chat.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    const c = cs.find((x) => new URL(x.url).origin === self.location.origin);
    if (c) return c.navigate(url).then((w) => (w || c).focus()).catch(() => c.focus());
    return self.clients.openWindow(url);
  }));
});
