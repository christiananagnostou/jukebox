import { describe, expect, it, vi } from 'vitest'

import { AggregatePager, aggregateItemAt, type AggregateCatalogState } from '~/services/library-client'
import type { JellyfinDestination } from '~/services/library-destination'

import { applyBrowseSearch, JellyfinBrowseCache, jellyfinPageFetcher } from './browse'
import type { JellyfinItem, JellyfinQuery } from './model'
import { loadJellyfinAlbum } from './playback'

const context = () => ({
  library: 'music',
  kind: 'albums' as const,
  search: 'live',
  album: '',
  artist: '',
  scrollTop: 2400,
})
const catalog = (): AggregateCatalogState<JellyfinItem> => ({
  pages: {},
  error: '',
  revision: 0,
  status: 'loading',
  total: 0,
})
const fixturePage = async (q: JellyfinQuery) => ({
  total: 10_000,
  items: Array.from({ length: q.limit }, (_, i) => ({
    id: String(q.offset + i),
    name: 'Synthetic album',
    kind: q.kind,
    album: '',
    artist: '',
    duration: '',
    trackNumber: 0,
    artwork: q.kind === 'artists' ? undefined : 'art-' + (q.offset + i),
  })),
})
const query = vi.fn(fixturePage)
const album = { kind: 'album', source: 'jellyfin', id: 'jf_aa10aa10aa10aa10_a1_ab01' } as const
const artist = { kind: 'artist', source: 'jellyfin', id: 'jf_aa10aa10aa10aa10_a1_ac01' } as const
const fixtureCollection = async (destination: JellyfinDestination): Promise<JellyfinItem> => ({
  id: destination.id,
  kind: destination.kind === 'album' ? 'albums' : 'artists',
  name: 'Collection',
  album: '',
  artist: '',
  duration: '',
  trackNumber: 0,
})

describe('Jellyfin virtual browsing', () => {
  it('shares detail reads only for a matching track, album and current library session', async () => {
    let time = 0
    const cache = new JellyfinBrowseCache(fixturePage, fixtureCollection, () => time)
    const id = 'jf_aa10aa10aa10aa10_a1_dc'
    const value = {
      genres: [],
      composers: [],
      studios: [],
      year: 1991,
      disc: null,
      albumArtist: null,
      audio: null,
      albumNotes: 'First edition',
      trackNotes: null,
    }
    const read = vi.fn(async () => value)
    const load = () => cache.playerDetails(id, album.id, read)
    await Promise.all([load(), load(), load()])
    expect(cache.cachedPlayerDetails(id, album.id)).toEqual(value)
    expect(cache.cachedPlayerDetails(id)).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
    cache.clearSource({ libraryId: 'a1' })
    expect(cache.cachedPlayerDetails(id, album.id)).toBeUndefined()
    const inFlight = load()
    cache.clear()
    await inFlight
    expect(cache.cachedPlayerDetails(id, album.id)).toBeUndefined()
    await load()
    time += 300001
    expect(cache.cachedPlayerDetails(id, album.id)).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('shares the account index across searches and pages, expires empty results and retires old accounts', async () => {
    let time = 0
    const cache = new JellyfinBrowseCache(fixturePage, fixtureCollection, () => time)
    const query = { q: '', offset: 0, limit: 1 }
    const rows = [
      { kind: 'jellyfin' as const, id: 'a', name: 'Current mix' },
      { kind: 'jellyfin' as const, id: 'b', name: 'Quiet night' },
    ]
    let finish!: (page: { items: typeof rows }) => void
    const held = vi.fn(
      () =>
        new Promise<{ items: typeof rows }>((resolve) => {
          finish = resolve
        })
    )
    const first = cache.playlistPage(query, held)
    cache.refreshPlaylists()
    const search = cache.playlistPage({ ...query, q: 'old' }, held)
    expect(held).toHaveBeenCalledTimes(1)
    cache.clear()
    const read = vi.fn(async () => ({ items: rows }))
    expect(await cache.playlistPage(query, read)).toMatchObject({ itemIds: ['a'], total: 2 })
    finish({ items: [{ kind: 'jellyfin', id: 'old', name: 'Old mix' }] })
    await Promise.all([first, search])
    expect(await cache.playlistPage({ ...query, offset: 1 }, read)).toMatchObject({ itemIds: ['b'], total: 2 })
    expect(await cache.playlistPage({ ...query, q: 'QUIET   night' }, read)).toMatchObject({ itemIds: ['b'], total: 1 })
    const partial = await cache.playlistPage({ ...query, q: 'night' }, read, async () => {
      throw { code: 'unavailable' }
    })
    expect(partial).toMatchObject({
      itemIds: ['b'],
      total: 1,
      metadata: 'Some Jellyfin playlist contents could not be searched.',
    })
    await expect(
      cache.playlistPage({ ...query, q: 'night' }, read, async () => {
        throw { code: 'expired' }
      })
    ).rejects.toMatchObject({ code: 'expired' })
    expect(read).toHaveBeenCalledTimes(1)
    cache.clearPlaylists()
    await expect(
      cache.playlistPage(query, async () => {
        throw Error('offline')
      })
    ).rejects.toThrow('offline')
    const noLists = vi.fn(async () => ({ items: [] }))
    await cache.playlistPage(query, noLists)
    await cache.playlistPage({ ...query, q: 'missing' }, noLists)
    expect(noLists).toHaveBeenCalledTimes(1)
    time += 5 * 60_000
    await cache.playlistPage(query, noLists)
    expect(noLists).toHaveBeenCalledTimes(2)
  })
  it('applies the shared search without changing the selected view or collection', () => {
    const state = { ...context(), kind: 'tracks' as const, album: 'ab', albumName: 'Album', restoreTop: 2400 }
    expect(applyBrowseSearch(state, 'new search')).toBe(true)
    expect(state).toMatchObject({
      search: 'new search',
      library: 'music',
      kind: 'tracks',
      album: 'ab',
      albumName: 'Album',
      scrollTop: 0,
      restoreTop: 0,
    })
    state.scrollTop = 500
    expect(applyBrowseSearch(state, 'new search')).toBe(false)
    expect(state.scrollTop).toBe(500)
    expect(applyBrowseSearch(state, '')).toBe(true)
    expect(state.search).toBe('')
    expect(state.kind).toBe('tracks')
  })
  it('keeps the captured request scope independent of later navigation', async () => {
    const state = context()
    const fetcher = jellyfinPageFetcher(state, query)
    state.library = 'different'
    state.search = ''
    const page = await fetcher({ offset: 200, limit: 100, direction: 'asc', q: '' })
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ library: 'music', search: 'live', offset: 200 }))
    expect(page.items[0].artwork).toBe('art-200')
    expect('itemIds' in page ? page.itemIds[0] : undefined).toBe('200')
  })

  it('loads windows on demand, reuses pages and bounds retained data in huge libraries', async () => {
    const state = catalog()
    const fetch = vi.fn(fixturePage)
    const pager = new AggregatePager(state, jellyfinPageFetcher(context(), fetch))
    await pager.reset({ direction: 'asc', q: 'live' })
    await pager.ensureRange(310, 320)
    expect(aggregateItemAt(state, 310)?.id).toBe('310')
    const count = fetch.mock.calls.length
    await pager.ensureRange(311, 321)
    expect(fetch).toHaveBeenCalledTimes(count)
    for (let index = 500; index < 2000; index += 100) await pager.ensureRange(index, index + 20)
    expect(Object.keys(state.pages).length).toBeLessThanOrEqual(5)
    expect(Object.values(state.pages).flat().length).toBeLessThanOrEqual(500)
    expect(state.total).toBe(10_000)
  })

  it('renders artwork delivered in the page without a follow-up request', async () => {
    const fetch = vi.fn(fixturePage)
    const result = await jellyfinPageFetcher(
      { ...context(), kind: 'artists' },
      fetch
    )({
      offset: 0,
      limit: 100,
      direction: 'asc',
      q: '',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(result.items[0].artwork).toBeUndefined()
  })

  it('discards an in-flight page after the view is disposed', async () => {
    const state = catalog()
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const pager = new AggregatePager(
      state,
      jellyfinPageFetcher(context(), async (q) => {
        await pending
        return query(q)
      })
    )
    const reset = pager.reset({ direction: 'asc', q: 'live' })
    await Promise.resolve()
    pager.dispose()
    release()
    await reset
    expect(state.pages).toEqual({})
    expect(state.total).toBe(0)
  })
})

describe('Jellyfin browse cache', () => {
  function firstPage(scope = context()): JellyfinQuery {
    const { library, kind, search, album, artist } = scope
    return { library, kind, search, album, artist, offset: 0, limit: 100 }
  }

  it('shares the prefetched page with browsing and playback within each account', async () => {
    for (const revision of [undefined, 3]) {
      const accounts = ['a'.repeat(32), 'b'.repeat(32)]
      const fetch = vi.fn(async (q: JellyfinQuery) => ({
        items: [{ ...(await fixtureCollection(album)), kind: 'tracks' as const, id: q.sourceId + '_cc' }],
        total: 1,
        revision,
      }))
      const cache = new JellyfinBrowseCache(fetch, fixtureCollection)
      for (const account of accounts) {
        const sourceId = `jf_${account}_a1`
        const destination = { ...album, id: sourceId + '_ab01' }
        await cache.prefetch(destination)
        const scope = { library: 'a1', kind: 'tracks' as const, search: '', album: 'ab01', artist: '', destination }
        const fetchPage = (query: JellyfinQuery) => cache.load(query)
        const visible = await jellyfinPageFetcher(scope, fetchPage)({ direction: 'asc', offset: 0, limit: 100, q: '' })
        const seed = await loadJellyfinAlbum(destination, fetchPage)
        expect(seed?.songs[0].id).toBe(sourceId + '_cc')
        expect(visible.items).toBe(cache.snapshot(scope)?.pages['0'])
        expect(fetch).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId }))
      }
      expect(fetch).toHaveBeenCalledTimes(accounts.length)
    }
  })

  it('coalesces concurrent reads and restores tabs without crossing search or library scope', async () => {
    const fetch = vi.fn(fixturePage)
    const cache = new JellyfinBrowseCache(fetch, fixtureCollection)
    const request = firstPage()
    const album = await Promise.all([cache.load(request), cache.load(request)])
    expect(album[0]).toBe(album[1])
    expect(fetch).toHaveBeenCalledTimes(1)
    const otherRoot = { ...request, library: 'other' }
    expect(cache.snapshot(otherRoot)).toBeUndefined()
    expect(cache.snapshot({ ...request, search: 'studio' })).toBeUndefined()
    const state = catalog()
    const pager = new AggregatePager(state, jellyfinPageFetcher(request, fetch))
    pager.restore({ direction: 'asc', q: 'live' }, cache.snapshot(request)!)
    await pager.ensureRange(0, 10)
    expect(aggregateItemAt(state, 9)?.artwork).toBe('art-9')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('expires old pages and caps the cache while keeping recently used searches', async () => {
    let time = 0
    const cache = new JellyfinBrowseCache(query, fixtureCollection, () => time)
    const request = firstPage()
    await cache.load(request)
    for (let index = 0; index < 17; index += 1) await cache.load({ ...request, search: 'search ' + index })
    await cache.load(request)
    await cache.load({ ...request, search: 'latest' })
    expect(cache.snapshot(request)).toBeTruthy()
    expect(cache.snapshot({ ...request, search: 'search 0' })).toBeUndefined()
    time = 5 * 60_000
    expect(cache.snapshot(request)).toBeUndefined()
  })

  it('keeps a cleared pending request from repopulating the cache', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const cache = new JellyfinBrowseCache(async (req) => {
      await wait
      return query(req)
    }, fixtureCollection)
    const request = firstPage()
    const pending = cache.load(request)
    cache.clear()
    release()
    await pending
    expect(cache.snapshot(request)).toBeUndefined()
  })

  it('scopes cached playlist windows and ordered snapshots to the playlist and active session', async () => {
    const cache = new JellyfinBrowseCache(fixturePage, fixtureCollection)
    const slice = { kind: 'page' as const, entries: [], tracks: {}, total: 1024 }
    const read = vi.fn(async () => slice)
    await Promise.all([cache.playlistWindow('one', 0, 32, read), cache.playlistWindow('one', 0, 32, read)])
    await cache.playlistWindow('two', 0, 32, read)
    expect(read).toHaveBeenCalledTimes(2)
    const detail = { entries: [], tracks: {}, canReorder: false, revision: 'a' }
    await cache.playlistDetail('one', async () => detail)
    expect(await cache.playlistWindow('one', 0, 32, read)).toEqual({ kind: 'complete', detail })
    cache.clearPlaylistRows('one')
    expect(await cache.playlistWindow('two', 0, 32, read)).toBe(slice)
    expect(await cache.playlistWindow('one', 0, 32, read)).toBe(slice)
    expect(read).toHaveBeenCalledTimes(3)
    let resolve!: (value: typeof detail) => void
    const pending = cache.playlistDetail(
      'one',
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    cache.clear()
    resolve(detail)
    await pending
    expect(await cache.playlistWindow('one', 0, 32, read)).toBe(slice)
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('invalidates only the refreshed root and keeps old requests from warming it', async () => {
    for (const refreshLibrary of ['music', 'other']) {
      const request = firstPage()
      const other = { ...request, library: 'other' }
      let release!: () => void
      const wait = new Promise<void>((resolve) => (release = resolve))
      const fetch = vi.fn(async (query: JellyfinQuery) => {
        if (query.library === refreshLibrary) await wait
        return fixturePage(query)
      })
      const cache = new JellyfinBrowseCache(fetch, fixtureCollection)
      const refreshed = refreshLibrary === 'music' ? request : other
      const retained = refreshLibrary === 'music' ? other : request
      await cache.load(retained)
      const pending = cache.load(refreshed)
      cache.clearSource({ libraryId: refreshLibrary })
      release()
      await pending
      expect(cache.snapshot(refreshed)).toBeUndefined()
      expect(cache.snapshot(retained)?.pages['0']).toHaveLength(100)
      await cache.load(retained)
      await cache.load(refreshed)
      expect(fetch).toHaveBeenCalledTimes(3)
    }
  })

  it('requeries cached live pages after discovering an overlap at the same total', async () => {
    for (const conflict of [0, 12, 42, 99]) {
      const request = firstPage()
      const fetch = vi.fn(async (query: JellyfinQuery) => {
        const page = await fixturePage(query)
        if (query.offset === 100) page.items[conflict].id = '9'
        return page
      })
      const cache = new JellyfinBrowseCache(fetch, fixtureCollection)
      await cache.load(request)
      await cache.load({ ...request, offset: 100 })
      expect(cache.snapshot(request)).toBeUndefined()
      await cache.load(request)
      expect(fetch).toHaveBeenCalledTimes(3)
    }
  })

  it('warms the exact collections and their first pages with bounded, deduplicated reads', async () => {
    const pages = vi.fn(fixturePage)
    const details = vi.fn(fixtureCollection)
    const cache = new JellyfinBrowseCache(pages, details)
    await Promise.all([cache.prefetch(album), cache.prefetch(artist), cache.prefetch(album)])
    expect(details).toHaveBeenCalledTimes(2)
    expect(pages.mock.calls.map(([query]) => query)).toEqual([
      { library: 'a1', kind: 'tracks', album: 'ab01', artist: '', search: '', offset: 0, limit: 100 },
      { library: 'a1', kind: 'albums', album: '', artist: 'ac01', search: '', offset: 0, limit: 100 },
    ])
    expect(cache.collection(album)).toBe(await cache.loadCollection(album))
    expect(cache.collection({ ...album, kind: 'artist' })).toBeUndefined()
    expect(cache.collection({ ...album, id: album.id.replace('aa10aa10aa10aa10', 'bb10bb10bb10bb10') })).toBeUndefined()
    expect(details).toHaveBeenCalledTimes(2)
  })

  it('limits speculative reads and does not restart one when a session is cleared', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const pages = vi.fn(fixturePage)
    const details = vi.fn(async (destination: JellyfinDestination) => {
      await wait
      return fixtureCollection(destination)
    })
    const cache = new JellyfinBrowseCache(pages, details)
    const pending = [cache.prefetch(album), cache.prefetch(artist)]
    await cache.prefetch({ ...album, id: 'jf_aa10aa10aa10aa10_a1_ab02' })
    expect(details).toHaveBeenCalledTimes(2)
    cache.clear()
    release()
    await Promise.all(pending)
    expect(pages).not.toHaveBeenCalled()
    expect(cache.collection(album)).toBeUndefined()
    expect(cache.collection(artist)).toBeUndefined()
  })
})
