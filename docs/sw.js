// 웹 푸시를 받아 알림으로 보여 주는 서비스 워커. 파일을 저장해 두지 않는다(대시보드는 늘 새로 받는다).
// 아이폰은 받은 푸시마다 알림을 보여야 한다(안 보이면 구독이 취소됨) - webkit.org/blog/12945/meet-web-push/
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(self.registration.showNotification(data.title || 'SNS 분석', {
    body: data.body || '',
    tag: data.tag,
    icon: 'icon-192.png',
    data: { url: data.url || './' },
  }));
});

// 알림을 누르면 열려 있는 대시보드를 앞으로, 없으면 새로 연다.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find((w) => 'focus' in w);
    if (open) return open.focus();
    return self.clients.openWindow(event.notification.data?.url || './');
  })());
});
