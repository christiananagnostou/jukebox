import { AUDIO_CACHE, LIBRARY_CACHE, cachedAudioResponse, trimCache } from './data-cache.js'

/* MOBILE_SHELL */
const buildShell = typeof BUILD_SHELL === 'undefined' ? null : BUILD_SHELL
const CACHE_NAME = `jukebox-shell-${buildShell?.version || 'development'}`
const ART_CACHE = 'jukebox-art-v1'
const SHELL_PATHS = new Set(
  buildShell?.paths || [
    '/',
    '/app.css',
    '/data-cache.js',
    '/manifest.webmanifest',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
  ]
)
const OWNED_CACHES = new Set([CACHE_NAME, LIBRARY_CACHE, ART_CACHE, AUDIO_CACHE])

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        cache.addAll(
          [...SHELL_PATHS].map((path) => new Request(new URL(path, self.location.origin), { cache: 'reload' }))
        )
      )
      .then(() => self.skipWaiting())
  )
})
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => {
        // Keep one previous shell for tabs still running its lazy Qwik modules.
        const previous = keys.filter((key) => key.startsWith('jukebox-shell-') && key !== CACHE_NAME).at(-1)
        return Promise.all(
          keys
            .filter((key) => key.startsWith('jukebox-') && !OWNED_CACHES.has(key) && key !== previous)
            .map((key) => caches.delete(key))
        )
      })
      .then(() => self.clients.claim())
  )
})

const offlineCopy = async (response) => {
  const headers = new Headers(response.headers)
  headers.set('x-jukebox-offline', 'true')
  return new Response(await response.arrayBuffer(), { status: response.status, headers })
}
const networkWithFallback = async (request, cacheName, limit, offline = false) => {
  let cache
  try {
    cache = await caches.open(cacheName)
  } catch {
    return fetch(request)
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 4000)
  try {
    const response = await fetch(new Request(request, { cache: 'reload', signal: controller.signal }))
    if (response.status >= 500) throw new Error('Server unavailable')
    if (response.ok) {
      // Cache failure must never turn a successful library request into an error.
      try {
        await cache.put(request, response.clone())
        await trimCache(cache, limit)
      } catch {
        /* Storage is full or unavailable. */
      }
    } else {
      await cache.delete(request)
    }
    return response
  } catch {
    const saved = await cache.match(request)
    return saved ? (offline ? offlineCopy(saved) : saved) : new Response('Not available offline', { status: 503 })
  } finally {
    clearTimeout(timeout)
  }
}

const rememberLocalSearch = async (url, response) => {
  const kind = url.searchParams.get('kind')
  if (!response.ok || !['tracks', 'albums', 'artists'].includes(kind)) return
  const { local } = await response.json()
  if (!Array.isArray(local?.items) || !Number.isSafeInteger(local.revision)) return
  const params = new URLSearchParams({ limit: '50', q: url.searchParams.get('q') ?? '' })
  const headers = {}
  if (kind === 'tracks') {
    headers['x-jukebox-catalog-revision'] = String(local.revision)
    if (local.nextCursor) headers['x-jukebox-next-cursor'] = local.nextCursor
  } else params.set('offset', '0')
  const cache = await caches.open(LIBRARY_CACHE)
  await cache.put(`/api/${kind}?${params}`, Response.json(kind === 'tracks' ? local.items : local, { headers }))
  await trimCache(cache, 40)
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return
  if (SHELL_PATHS.has(url.pathname)) {
    event.respondWith(
      (async () => {
        // The active worker's HTML and lazy modules were installed as one build.
        // An online host can already be serving the next build before its worker installs.
        let saved
        try {
          saved = await (await caches.open(CACHE_NAME)).match(url.pathname)
        } catch {
          /* An evicted shell can still load online. */
        }
        return saved ?? fetch(event.request)
      })()
    )
  } else if (/^\/(build|assets)\/[A-Za-z0-9_-]+\.(js|mjs|json|css)$/.test(url.pathname)) {
    event.respondWith(
      (async () => {
        // Only fall back through our own retained shells, never another app's caches.
        try {
          for (const name of (await caches.keys()).filter((key) => key.startsWith('jukebox-shell-')).reverse()) {
            const saved = await (await caches.open(name)).match(event.request)
            if (saved) return saved
          }
        } catch {
          /* Storage unavailable; normal online loading can still work. */
        }
        return fetch(event.request)
      })()
    )
  } else if (url.pathname === '/api/catalog/search') {
    const response = fetch(event.request)
    event.waitUntil(response.then((page) => rememberLocalSearch(url, page.clone())).catch(() => {}))
    event.respondWith(response)
  } else if (/^\/api\/(tracks|albums|artists|catalog\/groups\/local)$/.test(url.pathname)) {
    event.respondWith(networkWithFallback(event.request, LIBRARY_CACHE, 40, true))
  } else if (url.pathname === '/api/artwork' || /^\/api\/tracks\/[^/]+\/artwork$/.test(url.pathname)) {
    event.respondWith(
      (async () => {
        let cache
        try {
          cache = await caches.open(ART_CACHE)
        } catch {
          return fetch(event.request)
        }
        const saved = await cache.match(event.request)
        // Artwork is reused immediately, then refreshed while connected.
        if (saved) {
          event.waitUntil(networkWithFallback(event.request, ART_CACHE, 96))
          return saved
        }
        return networkWithFallback(event.request, ART_CACHE, 96)
      })()
    )
  } else if (/^\/api\/tracks\/[^/]+\/stream$/.test(url.pathname)) {
    event.respondWith(
      (async () => {
        let saved
        try {
          saved = await (await caches.open(AUDIO_CACHE)).match(url.href)
        } catch {
          return fetch(event.request)
        }
        if (saved) return cachedAudioResponse(saved, event.request.headers.get('range'))
        return fetch(event.request)
      })()
    )
  }
})
