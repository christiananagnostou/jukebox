import { beforeEach, describe, expect, it, vi } from 'vitest'

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))

import type { LibraryCatalogState, Song } from '~/App'

import {
  aggregateItemAt,
  AggregatePager,
  type AggregateCatalogState,
  AGGREGATE_PAGE_SIZE,
  catalogQuery,
  LIBRARY_PAGE_SIZE,
  LibraryPager,
  librarySongAt,
  loadTrackSelection,
  queryAlbums,
  queryArtists,
  queryFacets,
  queryStorage,
  queryTracks,
  resolvePlaybackTracks,
  type TrackPageFetcher,
} from './library-client'

const song = (id: number): Song => ({
  id: String(id),
  path: `/music/${id}.flac`,
  file: `${id}.flac`,
  title: `Track ${id}`,
  album: 'Album',
  artist: 'Artist',
  genre: '',
  bpm: 0,
  compilation: 0,
  date: '2026',
  encoder: '',
  trackTotal: 0,
  trackNumber: id,
  codec: 'flac',
  duration: '0:01:00.000',
  sampleRate: '44100',
  side: 1,
  startTime: 0,
  favorRating: 0,
  dateAdded: '2026-08-26',
  visualsPath: '',
})

const state = (): LibraryCatalogState => ({
  error: '',
  loadedSongCount: 0,
  pages: {},
  refreshKey: 0,
  revision: 0,
  status: 'loading',
  total: 0,
})

function fixtureFetcher(count: number, requests: string[] = []): TrackPageFetcher {
  return async (query) => {
    const start = query.cursor ? Number(query.cursor) : (query.offset ?? 0)
    requests.push(`${query.q}:${query.sort}:${query.direction}:${start}`)
    const end = Math.min(count, start + query.limit)
    const items = Array.from({ length: end - start }, (_, offset) => song(start + offset))
    const next = start + items.length
    return {
      items,
      nextCursor: next < count ? String(next) : undefined,
      revision: 7,
      total: count,
    }
  }
}

describe('catalogQuery', () => {
  it('maps the existing UI sort names to the native contract', () => {
    expect(catalogQuery('jazz', 'default')).toEqual({ direction: 'asc', q: 'jazz', sort: 'default' })
    expect(catalogQuery('', 'hertz-desc')).toEqual({ direction: 'desc', q: '', sort: 'sample_rate' })
    expect(catalogQuery('', 'date-added-asc')).toEqual({ direction: 'asc', q: '', sort: 'date_added' })
  })
})

describe('native library commands', () => {
  beforeEach(() => invokeMock.mockReset())

  it('sends exact track filters through the shared query boundary', async () => {
    const nativeTrack = { ...song(7), bpm: 123, encoder: 'Native encoder', genre: 'Electronic', trackTotal: 12 }
    invokeMock.mockResolvedValue({ items: [nativeTrack], revision: 3, total: 1 })
    const query = {
      album: 'Homogenic',
      artist: 'Björk',
      availability: 'available' as const,
      codec: 'flac',
      direction: 'asc' as const,
      genre: 'Electronic',
      limit: 50,
      minFavoriteRating: 1 as const,
      q: '',
      sort: 'track' as const,
      year: 1997,
    }

    const page = await queryTracks(query)

    expect(invokeMock).toHaveBeenCalledWith('query_tracks', { query })
    expect(page.items[0]).toMatchObject({ bpm: 123, encoder: 'Native encoder', genre: 'Electronic', trackTotal: 12 })
  })

  it('resolves only the requested playback track IDs through the bounded command', async () => {
    invokeMock.mockResolvedValue([song(2), song(1)])

    const resolved = await resolvePlaybackTracks(['2', '1'])

    expect(invokeMock).toHaveBeenCalledWith('resolve_playback_tracks', { trackIds: ['2', '1'] })
    expect(resolved.map((track) => track.id)).toEqual(['2', '1'])
  })

  it('resolves every requested ID when a restored session exceeds one native batch', async () => {
    const tracks = Array.from({ length: 10_013 }, (_, index) => song(index))
    const ids = tracks.map((track) => track.id)
    invokeMock.mockResolvedValueOnce(tracks.slice(0, 10_000)).mockResolvedValueOnce(tracks.slice(10_000))
    expect((await resolvePlaybackTracks(ids)).map((track) => track.id)).toEqual(ids)
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'resolve_playback_tracks', { trackIds: ids.slice(0, 10_000) })
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'resolve_playback_tracks', { trackIds: ids.slice(10_000) })
  })

  it('uses bounded aggregate query payloads for artist and album pages', async () => {
    invokeMock.mockResolvedValue({ items: [], revision: 3, total: 0 })
    const query = { artist: 'Björk', direction: 'desc' as const, limit: 50, offset: 100, q: 'ambient' }

    await queryArtists(query)
    await queryAlbums(query)

    expect(invokeMock).toHaveBeenNthCalledWith(1, 'query_artists', { query })
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'query_albums', { query })
  })

  it('sends bounded facet filters through the native boundary', async () => {
    invokeMock.mockResolvedValue({ items: [{ count: 4, value: 'Ambient' }], revision: 3, total: 1 })
    const query = {
      filters: {
        availability: 'available' as const,
        direction: 'asc' as const,
        genre: 'Ambient',
        limit: 100,
        q: '',
        sort: 'default' as const,
      },
      kind: 'genre' as const,
      limit: 50,
      offset: 0,
    }

    await queryFacets(query)

    expect(invokeMock).toHaveBeenCalledWith('query_facets', { query })
  })

  it('sends bounded storage traversal payloads through the native boundary', async () => {
    invokeMock.mockResolvedValue({ items: [], revision: 3, total: 0 })
    const query = {
      direction: 'asc' as const,
      limit: 100,
      offset: 200,
      parent: 'Albums/Live',
      q: '',
      rootId: 4,
    }

    await queryStorage(query)

    expect(invokeMock).toHaveBeenCalledWith('query_storage', { query })
  })
})

describe('LibraryPager', () => {
  it('loads one bounded page initially and adjacent pages on demand', async () => {
    const requests: string[] = []
    const catalog = state()
    const pager = new LibraryPager(catalog, fixtureFetcher(250, requests))

    await pager.reset('', 'default')
    expect(requests).toHaveLength(1)
    expect(catalog.loadedSongCount).toBe(LIBRARY_PAGE_SIZE)
    expect(catalog.total).toBe(250)

    await pager.ensureRange(100, 130)
    expect(requests).toHaveLength(2)
    expect(catalog.loadedSongCount).toBe(200)

    await pager.reload()
    expect(requests).toHaveLength(3)
    expect(catalog.loadedSongCount).toBe(LIBRARY_PAGE_SIZE)
  })

  it('retains one page at startup even for a 100,000-track catalog', async () => {
    const requests: string[] = []
    const catalog = state()
    const pager = new LibraryPager(catalog, fixtureFetcher(100_000, requests))

    await pager.reset('', 'default')

    expect(catalog.total).toBe(100_000)
    expect(catalog.loadedSongCount).toBe(LIBRARY_PAGE_SIZE)
    expect(requests).toHaveLength(1)
  })

  it('drops a cursor when its source page is evicted and keeps it for a resident neighbor', async () => {
    const fetchPage = vi.fn(fixtureFetcher(10_000))
    const pager = new LibraryPager(state(), fetchPage)
    await pager.reset('', 'default')
    await pager.ensureRange(500, 999)
    await pager.ensureRange(1000, 1000)
    expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: '1000', offset: undefined }))
    await pager.ensureRange(100, 100)
    expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: undefined, offset: 100 }))
  })

  it('fetches only visible unloaded pages for arbitrary jumps and revisits', async () => {
    const total = 100_000
    const requests: string[] = []
    const catalog = state()
    const pager = new LibraryPager(catalog, fixtureFetcher(total, requests))
    await pager.reset('', 'default')

    const indexes = [total - 1, 98_991, 0, 550, 72_245, 99_996, 70, total - 100]
    for (const index of indexes) {
      const retained = Boolean(librarySongAt(catalog, index))
      const before = requests.length
      await pager.ensureRange(index, index)
      expect(requests.length - before).toBe(retained ? 0 : 1)
      expect(librarySongAt(catalog, index)?.id).toBe(String(index))
      expect(Object.keys(catalog.pages).length).toBeLessThanOrEqual(5)
    }
    expect(requests[1]).toBe(':default:asc:99900')
  })

  it.each(['success', 'failure'])('starts a new query before a stale %s settles', async (outcome) => {
    const catalog = state()
    let release!: () => void
    const fetchPage: TrackPageFetcher = async (query) => {
      if (query.q === 'old') {
        await new Promise<void>((resolve) => (release = resolve))
        if (outcome === 'failure') throw new Error('Superseded failure')
      }
      return { items: [song(query.q === 'old' ? 1 : 2)], revision: 1, total: 1 }
    }
    const pager = new LibraryPager(catalog, fetchPage)

    const oldRequest = pager.reset('old', 'default')
    await Promise.resolve()
    await pager.reset('new', 'default')
    expect(librarySongAt(catalog, 0)?.id).toBe('2')
    release()
    await oldRequest

    expect(librarySongAt(catalog, 0)?.id).toBe('2')
    expect(catalog.error).toBe('')
  })

  it('keeps retained song pages below the documented cap', async () => {
    const catalog = state()
    const pager = new LibraryPager(catalog, fixtureFetcher(900))
    await pager.reset('', 'default')
    await pager.ensureRange(700, 750)

    expect(Object.keys(catalog.pages).length).toBeLessThanOrEqual(5)
    expect(catalog.loadedSongCount).toBeLessThanOrEqual(5 * LIBRARY_PAGE_SIZE)
  })

  it('preserves exact drill-down filters when a catalog refresh reloads the pager', async () => {
    const filters: string[] = []
    const catalog = state()
    const pager = new LibraryPager(catalog, async (query) => {
      filters.push(`${query.artist}:${query.album}`)
      return { items: [], revision: 1, total: 0 }
    })

    await pager.resetQuery({
      album: 'Album',
      artist: 'Artist',
      direction: 'asc',
      q: '',
      sort: 'track',
    })
    await pager.reload()

    expect(filters).toEqual(['Artist:Album', 'Artist:Album'])
  })
})

describe('AggregatePager', () => {
  it('rejects overlapping live offset pages even when the total is unchanged', async () => {
    for (const overlap of [0, 20, 50, 99]) {
      const catalog: AggregateCatalogState<number> = { error: '', pages: {}, revision: 0, status: 'loading', total: 0 }
      const pager = new AggregatePager(catalog, async ({ offset, limit }) => {
        const items = Array.from({ length: limit }, (_, index) => offset + index)
        if (offset === 100) items[overlap] = 7
        return { kind: 'live', items, itemIds: items.map(String), total: 200 }
      })
      await pager.reset({ q: '', direction: 'asc' })
      expect(catalog.status).toBe('ready')
      await pager.ensureRange(100, 101)
      expect(catalog.status).toBe('error')
      expect(catalog.pages['0']).toHaveLength(100)
      expect(catalog.pages['1']).toBeUndefined()
      expect(catalog.error).toContain('library changed')
    }
  })

  const aggregateState = (): AggregateCatalogState<number> => ({
    error: '',
    pages: {},
    revision: 0,
    status: 'loading',
    total: 0,
  })

  it.each(['success', 'failure'])('commits a new query before a held %s', async (outcome) => {
    const catalog = aggregateState()
    let resolveStale!: () => void
    const stale = new Promise<void>((resolve) => (resolveStale = resolve))
    const pager = new AggregatePager(catalog, async ({ q }) => {
      if (q === 'old') {
        await stale
        if (outcome === 'failure') throw new Error('Obsolete request')
      }
      const item = q === 'old' ? 1 : 2
      return { kind: 'live', items: [item], itemIds: [String(item)], total: 1 }
    })
    const old = pager.reset({ q: 'old', direction: 'asc' })
    await Promise.resolve()
    await pager.reset({ q: 'new', direction: 'asc' })
    expect(aggregateItemAt(catalog, 0)).toBe(2)
    resolveStale()
    await old
    expect(catalog).toMatchObject({ status: 'ready', error: '', pages: { '0': [2] } })
  })

  it('publishes a local preview only until the combined page or a new query wins, in either response order', async () => {
    for (const previewFirst of [true, false]) {
      for (const replace of [true, false]) {
        const catalog = aggregateState()
        let resolveFull!: () => void
        let resolveLocal!: () => void
        const full = new Promise<void>((resolve) => (resolveFull = resolve))
        const local = new Promise<void>((resolve) => (resolveLocal = resolve))
        const pager = new AggregatePager(catalog, async ({ q }) => {
          if (q === 'combined') await full
          if (q === 'local') await local
          const id = q === 'new' ? 3 : q === 'local' ? 1 : 2
          return { items: [id], total: 1, revision: id }
        })
        const combined = pager.reset({ q: 'combined', direction: 'asc' })
        const preview = pager.previewFirstPage({ q: 'local', direction: 'asc' })
        if (previewFirst) {
          resolveLocal()
          await preview
          expect(catalog).toMatchObject({ status: 'refreshing', pages: { 0: [1] } })
        }
        if (replace) await pager.reset({ q: 'new', direction: 'asc' })
        resolveFull()
        await combined
        resolveLocal()
        await preview
        expect(catalog).toMatchObject({ status: 'ready', pages: { 0: [replace ? 3 : 2] } })
      }
    }
  })

  it('uses the requested refresh reader even when the previous search had no matches', async () => {
    const catalog = aggregateState()
    const pager = new AggregatePager(catalog, async () => ({ items: [], revision: 1, total: 0 }))
    await pager.reset({ q: 'track', direction: 'asc' })
    const fresh = vi.fn(async () => ({ items: [1], revision: 2, total: 1 }))
    await pager.refresh(0, 0, fresh)
    expect(fresh).toHaveBeenCalledExactlyOnceWith({
      q: 'track',
      direction: 'asc',
      limit: AGGREGATE_PAGE_SIZE,
      offset: 0,
    })
    expect(aggregateItemAt(catalog, 0)).toBe(1)
  })

  it('keeps confirmed rows during refresh and discards superseded refresh results', async () => {
    for (const outcome of ['ready', 'empty', 'error'] as const) {
      for (const changeQuery of [false, true]) {
        const catalog = aggregateState()
        let resolveRefresh!: () => void
        const refreshGate = new Promise<void>((resolve) => (resolveRefresh = resolve))
        let callCount = 0
        const pager = new AggregatePager(catalog, async ({ q }) => {
          callCount += 1
          if (q === 'new') return { items: [3], revision: 3, total: 1 }
          if (callCount === 1) return { items: [1], revision: 1, total: 1 }
          await refreshGate
          if (outcome === 'error') throw new Error('Refresh failed')
          const items = outcome === 'empty' ? [] : [2]
          return { items, revision: 2, total: items.length }
        })
        await pager.reset({ q: '', direction: 'asc' })
        const refresh = pager.refresh(0, 0)
        await Promise.resolve()
        expect(catalog.status).toBe('refreshing')
        expect(aggregateItemAt(catalog, 0)).toBe(1)
        if (changeQuery) {
          await pager.reset({ q: 'new', direction: 'asc' })
          expect(aggregateItemAt(catalog, 0)).toBe(3)
        }
        resolveRefresh()
        await refresh
        if (changeQuery) {
          expect(catalog.status).toBe('ready')
          expect(aggregateItemAt(catalog, 0)).toBe(3)
        } else if (outcome === 'error') {
          expect(catalog.status).toBe('error')
          expect(aggregateItemAt(catalog, 0)).toBe(1)
        } else {
          expect(catalog.status).toBe('ready')
          expect(aggregateItemAt(catalog, 0)).toBe(outcome === 'empty' ? undefined : 2)
        }
      }
    }
  })

  it('loads direct bounded pages and caps retained memory', async () => {
    const requests: number[] = []
    const catalog = aggregateState()
    const pager = new AggregatePager(catalog, async (query) => {
      requests.push(query.offset)
      const items = Array.from({ length: query.limit }, (_, index) => query.offset + index)
      return { items, revision: 4, total: 1_000 }
    })

    await pager.reset({ direction: 'asc', q: '' })
    await pager.ensureRange(700, 799)

    expect(requests).toEqual([0, 700])
    expect(aggregateItemAt(catalog, 750)).toBe(750)
    expect(Object.keys(catalog.pages)).toHaveLength(2)

    for (let page = 1; page <= 6; page += 1) {
      await pager.ensureRange(page * AGGREGATE_PAGE_SIZE, page * AGGREGATE_PAGE_SIZE)
    }
    expect(Object.keys(catalog.pages).length).toBeLessThanOrEqual(5)
  })

  it('restarts at the first page when revisions change', async () => {
    const requests: number[] = []
    const catalog = aggregateState()
    let revision = 1
    const pager = new AggregatePager(catalog, async (query) => {
      requests.push(query.offset)
      return { items: [query.offset], revision, total: 200 }
    })

    await pager.reset({ direction: 'asc', q: '' })
    revision = 2
    await pager.ensureRange(100, 100)

    expect(requests).toEqual([0, 100, 0])
    expect(catalog.revision).toBe(2)
    expect(catalog.pages['1']).toBeUndefined()
  })
})

describe('loadTrackSelection', () => {
  it('loads repeated bounded pages only after an explicit selection action', async () => {
    const requests: string[] = []
    const songs = await loadTrackSelection(
      { album: 'Album', artist: 'Artist', direction: 'asc', q: '', sort: 'track' },
      { fetchPage: fixtureFetcher(205, requests) }
    )

    expect(songs).toHaveLength(205)
    expect(requests).toHaveLength(3)
  })

  it('stops reading an obsolete context at any page boundary', async () => {
    for (const cancelAt of [1, 2, 3, 4]) {
      const controller = new AbortController()
      let pages = 0
      const fetchPage = fixtureFetcher(450)
      const songs = await loadTrackSelection(
        { direction: 'asc', q: '', sort: 'default' },
        {
          signal: controller.signal,
          fetchPage: async (query) => {
            if (++pages === cancelAt) controller.abort()
            return fetchPage(query)
          },
        }
      )
      expect(pages).toBe(cancelAt)
      expect(songs).toEqual([])
    }
  })

  it('preserves root and path filters across every selection page', async () => {
    const requests: Array<{ pathPrefix?: string; rootId?: number }> = []
    const songs = await loadTrackSelection(
      { direction: 'asc', pathPrefix: 'Albums/Live', q: '', rootId: 4, sort: 'default' },
      {
        fetchPage: async (query) => {
          requests.push({ pathPrefix: query.pathPrefix, rootId: query.rootId })
          return {
            items: query.cursor ? [] : [song(1)],
            nextCursor: query.cursor ? undefined : 'next',
            revision: 1,
            total: 1,
          }
        },
      }
    )

    expect(songs).toHaveLength(1)
    expect(requests).toEqual([
      { pathPrefix: 'Albums/Live', rootId: 4 },
      { pathPrefix: 'Albums/Live', rootId: 4 },
    ])
  })
})
