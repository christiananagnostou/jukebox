import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

const origin = 'https://music.example.test'
let handlers, stores, network
const key = (request) => new URL(typeof request === 'string' ? request : request.url, origin).href
const store = (name) => {
  if (!stores.has(name)) {
    const entries = new Map()
    stores.set(name, {
      async addAll(requests) {
        const entries = await Promise.all(requests.map(async (request) => [request, await fetch(request)]))
        if (entries.some(([, response]) => !response.ok)) throw new Error('Incomplete shell')
        for (const [request, response] of entries) await this.put(request, response)
      },
      match: async (request) => entries.get(key(request))?.clone(),
      put: async (request, response) => entries.set(key(request), response.clone()),
      delete: async (request) => entries.delete(key(request)),
      keys: async () => [...entries.keys()].map((url) => new Request(url)),
    })
  }
  return stores.get(name)
}
const request = async (path, options) => {
  let response
  const background = []
  handlers.fetch({
    request: new Request(new URL(path, origin), options),
    respondWith: (value) => (response = value),
    waitUntil: (value) => background.push(value),
  })
  const result = await response
  await Promise.all(background)
  return result
}

beforeEach(async () => {
  vi.resetModules()
  handlers = {}
  stores = new Map()
  network = vi.fn()
  vi.stubGlobal('fetch', network)
  vi.stubGlobal('caches', {
    open: async (name) => store(name),
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
  })
  vi.stubGlobal('self', {
    location: { origin },
    addEventListener: (name, handler) => (handlers[name] = handler),
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  })
  await import('./sw.js')
})
afterEach(() => vi.unstubAllGlobals())

describe('private player service worker', () => {
  it('keeps each installed shell and its lazy chunks together during an update and offline reload', async () => {
    const activateVersion = async (version) => {
      vi.stubGlobal('BUILD_SHELL', { version, paths: ['/', `/build/${version}.js`] })
      vi.resetModules()
      await import('./sw.js')
      for (const phase of ['install', 'activate']) {
        let completion
        handlers[phase]({ waitUntil: (value) => (completion = value) })
        await completion
      }
    }
    let deployed = 'one'
    network.mockImplementation(async (request) => {
      expect(request.cache).toBe('reload')
      const path = new URL(request.url).pathname
      return new Response(path === '/' ? `/build/${deployed}.js` : `chunk:${deployed}`)
    })
    await activateVersion('one')
    deployed = 'two'
    expect(await (await request('/')).text()).toBe('/build/one.js')
    await activateVersion('two')
    network.mockRejectedValue(new TypeError('Disconnected'))
    const newEntry = await (await request('/')).text()
    expect(newEntry).toBe('/build/two.js')
    expect(await (await request(newEntry)).text()).toBe('chunk:two')
    expect(await (await request('/build/one.js')).text()).toBe('chunk:one')
  })

  it('retains one previous shell and serves its lazy modules to an already-open tab', async () => {
    await store('jukebox-shell-oldest').put('/build/old.js', new Response('obsolete'))
    await store('jukebox-shell-previous').put('/build/previous.js', new Response('previous'))
    store('jukebox-shell-development')
    store('unrelated-app')
    let activation
    handlers.activate({
      waitUntil: (value) => {
        activation = value
      },
    })
    await activation
    expect(stores.has('jukebox-shell-oldest')).toBe(false)
    expect(stores.has('jukebox-shell-previous')).toBe(true)
    expect(stores.has('unrelated-app')).toBe(true)
    expect(await (await request('/build/previous.js')).text()).toBe('previous')
    expect(network).not.toHaveBeenCalled()
  })
  it('caches visited catalog pages and marks fallback data as offline', async () => {
    network.mockResolvedValueOnce(Response.json({ items: ['Album'], revision: 2 }))
    expect((await request('/api/albums')).headers.has('x-jukebox-offline')).toBe(false)
    network.mockRejectedValueOnce(new TypeError('Disconnected'))
    const fallback = await request('/api/albums')
    expect(fallback.headers.get('x-jukebox-offline')).toBe('true')
    expect(await fallback.json()).toEqual({ items: ['Album'], revision: 2 })
    expect((await request('/api/artists')).status).toBe(503)
  })

  it('does not hide authorization failures behind cached private data', async () => {
    await store('jukebox-library-v1').put('/api/albums', Response.json({ items: ['Old album'] }))
    network.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
    expect((await request('/api/albums')).status).toBe(401)
    network.mockRejectedValueOnce(new TypeError('Disconnected'))
    expect((await request('/api/albums')).status).toBe(503)
  })

  it('keeps only the local portion of mixed search available offline', async () => {
    const local = { items: ['Local song'], revision: 7, nextCursor: 'next' }
    const jellyfin = { jf_1234567890abcdef_a1: { items: ['Private song'], revision: 19 } }
    const mixed = '/api/catalog/search?kind=tracks&q=rosas&sources=jf_1234567890abcdef_a1'
    network.mockResolvedValueOnce(Response.json({ local, jellyfin }))
    expect(await (await request(mixed)).json()).toEqual({ local, jellyfin })
    const offlinePath = '/api/tracks?limit=50&q=rosas'
    expect((await store('jukebox-library-v1').keys()).map(key)).toEqual([new URL(offlinePath, origin).href])
    network.mockRejectedValueOnce(new TypeError('Disconnected'))
    const cached = await request(offlinePath)
    expect(cached.headers.get('x-jukebox-offline')).toBe('true')
    expect(cached.headers.get('x-jukebox-next-cursor')).toBe('next')
    expect(await cached.json()).toEqual(local.items)
  })

  it('serves byte ranges from explicitly saved audio without network access', async () => {
    await store('jukebox-audio-v1').put('/api/tracks/42/stream', new Response('abcdefghij'))
    const response = await request('/api/tracks/42/stream', { headers: { Range: 'bytes=2-5' } })
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(await response.text()).toBe('cdef')
    expect(network).not.toHaveBeenCalled()
  })

  it('does not automatically store streamed music', async () => {
    network.mockResolvedValueOnce(new Response('audio'))
    expect(await (await request('/api/tracks/42/stream')).text()).toBe('audio')
    expect(await store('jukebox-audio-v1').keys()).toHaveLength(0)
  })

  it('keeps online browsing available when cache storage is unavailable', async () => {
    vi.stubGlobal('caches', {
      open: async () => {
        throw new Error('Storage unavailable')
      },
    })
    network.mockResolvedValueOnce(Response.json({ items: ['Album'] }))
    expect(await (await request('/api/albums')).json()).toEqual({ items: ['Album'] })
  })

  it('leaves cross-origin and mutating requests alone', async () => {
    expect(await request('https://other.example.test/api/albums')).toBeUndefined()
    expect(await request('/api/albums', { method: 'POST' })).toBeUndefined()
    expect(network).not.toHaveBeenCalled()
  })
})
