import { describe, expect, it, vi } from 'vitest'
import { AggregatePager, aggregateItemAt, type AggregateCatalogState } from '~/services/library-client'
import {
  captureBrowseContext,
  applyBrowseSearch,
  jellyfinPageFetcher,
  type JellyfinBrowseContext,
  type JellyfinDisplayItem,
} from './browse'
import type { JellyfinQuery } from './model'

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
const catalog = (): AggregateCatalogState<JellyfinDisplayItem> => ({
  pages: {},
  error: '',
  revision: 0,
  status: 'loading',
  total: 0,
})
const query = vi.fn(async (q: JellyfinQuery) => ({
  total: 10_000,
  items: Array.from({ length: q.limit }, (_, i) => ({
    id: String(q.offset + i),
    name: 'Synthetic album',
    kind: q.kind,
    album: '',
    artist: '',
    duration: '',
    trackNumber: 0,
  })),
}))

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
    const fetcher = jellyfinPageFetcher(state, 3, query, async (ids) => ids.map((id) => 'art-' + id))
    state.library = 'different'
    state.search = ''
    const page = await fetcher({ offset: 200, limit: 100, direction: 'asc', q: '' })
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ library: 'music', search: 'live', offset: 200 }))
    expect(page.items[0].artwork).toBe('art-200')
    expect(page.revision).toBe(3)
  })

  it('loads windows on demand, reuses pages and bounds retained data in huge libraries', async () => {
    const state = catalog()
    const fetch = vi.fn(query)
    const pager = new AggregatePager(
      state,
      jellyfinPageFetcher(context(), 1, fetch, async () => [])
    )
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

  it('does not request artist artwork', async () => {
    const art = vi.fn(async () => [])
    await jellyfinPageFetcher(
      { ...context(), kind: 'artists' },
      1,
      query,
      art
    )({
      offset: 0,
      limit: 100,
      direction: 'asc',
      q: '',
    })
    expect(art).not.toHaveBeenCalled()
  })

  it('discards an in-flight page after the view is disposed', async () => {
    const state = catalog()
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const pager = new AggregatePager(
      state,
      jellyfinPageFetcher(
        context(),
        1,
        async (q) => {
          await pending
          return query(q)
        },
        async () => []
      )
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
