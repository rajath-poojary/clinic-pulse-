const CACHE_NAME = 'pulse-clinic-shell-v3'

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    await cache.addAll(['/', '/staff', '/display'])
    const shell = await cache.match('/')
    const html = await shell.text()
    const assets = Array.from(html.matchAll(/(?:src|href)="([^"]+)"/g), match => match[1])
      .filter(asset => asset.startsWith('/assets/'))
    if (assets.length) await cache.addAll(assets)
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return
  const requestUrl = new URL(event.request.url)
  if (requestUrl.origin !== self.location.origin ||
      !(requestUrl.pathname === '/' || requestUrl.pathname === '/display' ||
        requestUrl.pathname === '/staff' || requestUrl.pathname.startsWith('/assets/'))) return

  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(event.request)
        if (response.ok) await (await caches.open(CACHE_NAME)).put(event.request, response.clone())
        return response
      } catch (error) {
        const cached = await caches.match(event.request) || await caches.match('/')
        if (cached) return cached
        throw error
      }
    })())
    return
  }

  event.respondWith((async () => {
    const cached = await caches.match(event.request)
    if (cached) return cached
    const response = await fetch(event.request)
    if (response.ok) await (await caches.open(CACHE_NAME)).put(event.request, response.clone())
    return response
  })())
})

self.addEventListener('push', event => {
  let message = {}
  try { message = event.data ? event.data.json() : {} } catch (error) {
    console.error('Invalid push notification payload:', error)
  }
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const dashboardVisible = clients.some(client => {
      const url = new URL(client.url)
      return url.origin === self.location.origin &&
        url.pathname === '/' && client.visibilityState === 'visible'
    })
    if (dashboardVisible) return
    await self.registration.showNotification(message.title || 'Clinic queue update', {
      body: message.body || 'There is an update to your clinic visit.',
      tag: message.tag || 'clinic-queue-leave-alert',
      data: { url: message.url || '/' }
    })
  })())
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = new URL(event.notification.data?.url || '/', self.location.origin).href
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      const existing = clients.find(client => client.url === url)
      if (existing) return existing.focus()
      return self.clients.openWindow(url)
    })
  )
})
