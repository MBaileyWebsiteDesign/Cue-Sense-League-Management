// Imported into the generated service worker (see vite.config.js importScripts).
// Shows a notification when the server pushes one, sets the app-icon badge, and
// opens the right page when the notification is tapped.
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : '' };
  }
  const tasks = [
    self.registration.showNotification(data.title || 'Cue Sense', {
      body: data.body || '',
      icon: '/pwa-192.png',
      badge: '/favicon.png',
      tag: data.tag || undefined,
      renotify: !!data.tag,
      data: { url: data.url || '/' },
    }),
  ];
  if (typeof data.badgeCount === 'number' && self.navigator && 'setAppBadge' in self.navigator) {
    tasks.push(data.badgeCount > 0 ? self.navigator.setAppBadge(data.badgeCount) : self.navigator.clearAppBadge());
  }
  event.waitUntil(Promise.all(tasks.map((t) => Promise.resolve(t).catch(() => {}))));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          if ('navigate' in client) client.navigate(target).catch(() => {});
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
