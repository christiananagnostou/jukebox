import { describe, expect, it, vi } from 'vitest'
import { AggregatePager, aggregateItemAt, type AggregateCatalogState } from '~/services/library-client'
import {
  captureBrowseContext,
  applyBrowseSearch,
  JellyfinPageCache,
  jellyfinPageFetcher,
  type JellyfinBrowseContext,
} from './browse'
import type { JellyfinItem, JellyfinQuery } from './model'

const context = (): JellyfinBrowseContext => ({
  library: 'music',
  kind: 'albums',
  search: 'live',
  album: '',
  artist: '',
  albumName: '',
  artistName: '',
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

describe('Jellyfin virtual browsing', () => {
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
  it('captures the exact search, library, drilldown and scroll position for Back', () => {
    const state = context()
    const previous = captureBrowseContext(state)
    Object.assign(state, { kind: 'tracks', album: 'ab', search: '', scrollTop: 0 })
    expect(previous).toEqual(context())
    Object.assign(state, previous)
    expect(state).toEqual(context())
  })

  it('keeps the captured request scope independent of later navigation', async () => {
    const state = context()
    const fetcher = jellyfinPageFetcher(state, 3, query)
    state.library = 'different'
    state.search = ''
    const page = await fetcher({ offset: 200, limit: 100, direction: 'asc', q: '' })
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ library: 'music', search: 'live', offset: 200 }))
    expect(page.items[0].artwork).toBe('art-200')
    expect(page.revision).toBe(3)
  })

  it('loads windows on demand, reuses pages and bounds retained data in huge libraries', async () => {
    const state = catalog()
    const fetch = vi.fn(fixturePage)
    const pager = new AggregatePager(state, jellyfinPageFetcher(context(), 1, fetch))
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
      1,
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
      jellyfinPageFetcher(context(), 1, async (q) => {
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

describe('Jellyfin page cache', () => {
  function firstPage(scope = context()): JellyfinQuery {
    const { library, kind, search, album, artist } = scope
    return { library, kind, search, album, artist, offset: 0, limit: 100 }
  }

  it('coalesces concurrent reads and restores tabs without crossing search or library scope', async () => {
    const fetch = vi.fn(fixturePage)
    const cache = new JellyfinPageCache(fetch)
    const request = firstPage()
    const album = await Promise.all([cache.load(request), cache.load(request)])
    expect(album[0]).toBe(album[1])
    expect(fetch).toHaveBeenCalledTimes(1)
    const otherRoot = { ...request, library: 'other' }
    expect(cache.snapshot(otherRoot, 3)).toBeUndefined()
    expect(cache.snapshot({ ...request, search: 'studio' }, 3)).toBeUndefined()
    const state = catalog()
    const pager = new AggregatePager(state, jellyfinPageFetcher(request, 4, fetch))
    pager.restore({ direction: 'asc', q: 'live' }, cache.snapshot(request, 4)!)
    await pager.ensureRange(0, 10)
    expect(aggregateItemAt(state, 9)?.artwork).toBe('art-9')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('expires old pages and caps the cache while keeping recently used searches', async () => {
    let time = 0
    const cache = new JellyfinPageCache(query, () => time)
    const request = firstPage()
    await cache.load(request)
    for (let index = 0; index < 17; index += 1) await cache.load({ ...request, search: 'search ' + index })
    await cache.load(request)
    await cache.load({ ...request, search: 'latest' })
    expect(cache.snapshot(request, 1)).toBeTruthy()
    expect(cache.snapshot({ ...request, search: 'search 0' }, 1)).toBeUndefined()
    time = 60_000
    expect(cache.snapshot(request, 1)).toBeUndefined()
  })

  it('keeps a cleared pending request from repopulating the cache', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const cache = new JellyfinPageCache(async (req) => {
      await wait
      return query(req)
    })
    const request = firstPage()
    const pending = cache.load(request)
    cache.clear()
    release()
    await pending
    expect(cache.snapshot(request, 2)).toBeUndefined()
  })
})
