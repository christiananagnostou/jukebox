self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const shells = (await caches.keys()).filter((name) => name.startsWith('jukebox-shell-'))
        await Promise.all(shells.map((name) => caches.delete(name)))
      } finally {
        await self.registration.unregister()
      }
    })()
  )
})
