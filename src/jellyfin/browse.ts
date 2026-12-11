import {
  AGGREGATE_PAGE_SIZE,
  type AggregateCatalogSnapshot,
  type AggregatePage,
  type LiveOffsetPage,
  type AggregateQuery,
} from '~/services/library-client'
import type { JellyfinDestination } from '~/services/library-destination'
import { normalizeCatalogSearch } from '~/services/library-search'
import type { PlaylistPageQuery } from '~/services/playlist-client'

import {
  parseJellyfinId,
  type JellyfinItem,
  type JellyfinTrackDetails,
  type JellyfinQuery,
  type JellyfinPage,
  type JellyfinPlaylistSummary,
  type JellyfinPlaylistRead,
  type JellyfinPlaylistDetail,
  type PlaylistSearchHits,
} from './model'

type BrowseScope = Omit<JellyfinQuery, 'offset' | 'limit'> & { destination?: JellyfinDestination }
type FetchPage = (query: JellyfinQuery) => Promise<JellyfinPage>
type FetchCollection = (destination: JellyfinDestination) => Promise<JellyfinItem>

const MAX_CACHED_PAGES = 18
const MAX_CACHED_COLLECTIONS = 36
const MAX_PREFETCHES = 2
const CACHE_LIFETIME_MS = 5 * 60_000

function queryScope({
  library,
  sourceId,
  destination,
  descending,
  kind,
  search,
  album,
  artist,
}: BrowseScope): BrowseScope {
  return {
    library,
    sourceId: sourceId ?? parseJellyfinId(destination?.id)?.sourceId,
    descending,
    kind,
    search: search.trim(),
    album,
    artist,
  }
}

export function jellyfinScopeKey(scope: BrowseScope): string {
  return JSON.stringify(queryScope(scope))
}

export function applyBrowseSearch(
  state: { search: string; scrollTop: number; restoreTop: number },
  search: string
): boolean {
  if (state.search.trim() === search.trim()) return false
  state.search = search
  state.scrollTop = 0
  state.restoreTop = 0
  return true
}

// Capture scope once per controller: old responses cannot leak into a new view.
export function jellyfinPageFetcher(
  scope: BrowseScope,
  queryItems: FetchPage
): (query: AggregateQuery) => Promise<AggregatePage<JellyfinItem> | LiveOffsetPage<JellyfinItem>> {
  const context = queryScope(scope)
  return async ({ offset, limit }) => {
    const page = await queryItems({ ...context, offset, limit })
    const { revision, items, total } = page
    return revision === undefined
      ? { kind: 'live', total, items, itemIds: items.map(({ id }) => id), indexing: page.indexing }
      : { revision, total, items }
  }
}

function playerDetailsKey(id: string, albumId?: string) {
  return `${albumId || ''}:${id}`
}

type CachedPage = {
  scope: string
  offset: number
  limit: number
  page: JellyfinPage
}

class RecentReads<Value> {
  private readonly values = new Map<string, { value: Value; expires: number }>()
  private readonly pending = new Map<string, Promise<Value>>()

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number
  ) {}

  get(key: string): Value | undefined {
    const entry = this.values.get(key)
    if (!entry) return undefined
    this.values.delete(key)
    if (entry.expires <= this.now()) return undefined
    this.values.set(key, entry)
    return entry.value
  }

  freshEntries(): Array<[string, Value]> {
    const now = this.now()
    return [...this.values].flatMap(([key, entry]) => (entry.expires > now ? [[key, entry.value]] : []))
  }

  load(key: string, read: () => Promise<Value>, cacheable: (value: Value) => boolean = () => true): Promise<Value> {
    const cached = this.get(key)
    if (cached !== undefined) return Promise.resolve(cached)
    const pending = this.pending.get(key)
    if (pending) return pending
    const request = read()
      .then((value) => {
        if (this.pending.get(key) === request && cacheable(value)) {
          this.values.set(key, { value, expires: this.now() + CACHE_LIFETIME_MS })
          if (this.values.size > this.maxEntries) this.values.delete(this.values.keys().next().value!)
        }
        return value
      })
      .finally(() => {
        if (this.pending.get(key) === request) this.pending.delete(key)
      })
    this.pending.set(key, request)
    return request
  }

  forgetValues(): void {
    this.values.clear()
  }

  clearMatching(match: (key: string) => boolean): void {
    for (const key of [...this.values.keys(), ...this.pending.keys()]) {
      if (!match(key)) continue
      this.values.delete(key)
      this.pending.delete(key)
    }
  }

  clear(): void {
    this.values.clear()
    this.pending.clear()
  }
}

const collectionKey = ({ kind, id }: JellyfinDestination) => `${kind}:${id}`

/** Bounded metadata for the active desktop session. Audio is never cached here. */
type PlaylistIndex = { items: JellyfinPlaylistSummary[]; warning?: string }

export class JellyfinBrowseCache {
  private readonly pages: RecentReads<CachedPage>
  private readonly collections: RecentReads<JellyfinItem>
  private readonly trackDetails: RecentReads<JellyfinTrackDetails>
  private readonly playlists: RecentReads<PlaylistIndex>
  private readonly playlistSearch: RecentReads<PlaylistSearchHits>
  private readonly playlistDetails: RecentReads<JellyfinPlaylistDetail>
  private readonly playlistRows: RecentReads<JellyfinPlaylistRead>
  private readonly playlistMetadata: RecentReads<Record<string, JellyfinItem>>
  private readonly prefetching = new Map<string, symbol>()

  constructor(
    private readonly fetchPage: FetchPage,
    private readonly fetchCollection: FetchCollection,
    now = Date.now
  ) {
    this.pages = new RecentReads(MAX_CACHED_PAGES, now)
    this.collections = new RecentReads(MAX_CACHED_COLLECTIONS, now)
    this.trackDetails = new RecentReads(MAX_CACHED_COLLECTIONS, now)
    this.playlists = new RecentReads(1, now)
    this.playlistSearch = new RecentReads(8, now)
    this.playlistRows = new RecentReads(MAX_CACHED_PAGES, now)
    this.playlistMetadata = new RecentReads(MAX_CACHED_PAGES, now)
    this.playlistDetails = new RecentReads(1, now)
  }

  async playlistPage(
    { q, offset, limit }: PlaylistPageQuery & { q: string },
    read: () => Promise<PlaylistIndex>,
    contents?: () => Promise<PlaylistSearchHits>
  ): Promise<LiveOffsetPage<JellyfinPlaylistSummary, string>> {
    const { items: all, warning } = await this.playlists.load('account', read)
    const term = normalizeCatalogSearch(q).toLowerCase()
    let hits: PlaylistSearchHits | undefined
    if (term && all.length && contents) {
      try {
        hits = await contents()
      } catch (error) {
        // Keep verified name matches when a content lookup temporarily fails.
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'unavailable')) throw error
        hits = { counts: {}, trackIds: [], incomplete: true }
      }
    }
    const matches = term
      ? all.flatMap((row) => {
          const matchingTracks = hits?.counts[row.id] ?? 0
          if (matchingTracks) return [{ ...row, matchingTracks }]
          return normalizeCatalogSearch(row.name).toLowerCase().includes(term) ? [row] : []
        })
      : all
    const items = matches.slice(offset, offset + limit)
    return {
      kind: 'live',
      metadata: warning || (hits?.incomplete ? 'Some Jellyfin playlist contents could not be searched.' : undefined),
      items,
      itemIds: items.map(({ id }) => id),
      total: matches.length,
    }
  }

  cachedPlayerDetails(id: string, albumId?: string) {
    return this.trackDetails.get(playerDetailsKey(id, albumId))
  }

  playerDetails(id: string, albumId: string | undefined, read: () => Promise<JellyfinTrackDetails>) {
    return this.trackDetails.load(playerDetailsKey(id, albumId), read)
  }

  searchPlaylist(key: string, read: () => Promise<PlaylistSearchHits>) {
    return this.playlistSearch.load(key, read, (hits) => !hits.incomplete)
  }

  playlistName(id: string) {
    return this.playlists.get('account')?.items.find((playlist) => playlist.id === id)?.name
  }

  playlistWindow(id: string, offset: number, limit: number, read: () => Promise<JellyfinPlaylistRead>) {
    const detail = offset === 0 ? this.playlistDetails.get(id) : undefined
    return detail
      ? Promise.resolve({ kind: 'complete' as const, detail })
      : this.playlistRows.load(`${id}:${offset}:${limit}`, read)
  }

  playlistTracks(id: string, ids: string[], read: () => Promise<Record<string, JellyfinItem>>) {
    return this.playlistMetadata.load(id + ':' + JSON.stringify(ids), read)
  }

  playlistDetail(id: string, read: () => Promise<JellyfinPlaylistDetail>) {
    return this.playlistDetails.load(id, read)
  }

  clearPlaylistRows(id?: string): void {
    this.playlistSearch.clear()
    if (id) {
      this.playlistRows.clearMatching((key) => key.startsWith(id + ':'))
      this.playlistMetadata.clearMatching((key) => key.startsWith(id + ':'))
      this.playlistDetails.clearMatching((key) => key === id)
    } else {
      this.playlistRows.clear()
      this.playlistMetadata.clear()
      this.playlistDetails.clear()
    }
  }

  refreshPlaylists(): void {
    this.playlistSearch.clear()
    this.playlists.forgetValues()
    this.playlistRows.forgetValues()
    this.playlistMetadata.forgetValues()
    this.playlistDetails.forgetValues()
  }

  clearPlaylists(): void {
    this.clearPlaylistRows()
    this.playlists.clear()
  }

  async load(query: JellyfinQuery): Promise<JellyfinPage> {
    const scope = jellyfinScopeKey(query)
    const { offset, limit } = query
    const entry = await this.pages.load(
      JSON.stringify([query.library, scope, offset, limit]),
      async () => ({ scope, offset, limit, page: await this.fetchPage(query) }),
      ({ page }) => !page.indexing
    )
    return entry.page
  }

  collection(destination: JellyfinDestination): JellyfinItem | undefined {
    return this.collections.get(collectionKey(destination))
  }

  loadCollection(destination: JellyfinDestination): Promise<JellyfinItem> {
    return this.collections.load(collectionKey(destination), () => this.fetchCollection(destination))
  }

  async prefetch(destination: JellyfinDestination): Promise<void> {
    const identity = parseJellyfinId(destination.id)
    const key = collectionKey(destination)
    if (!identity || this.prefetching.has(key) || this.prefetching.size >= MAX_PREFETCHES) return
    const request = Symbol()
    this.prefetching.set(key, request)
    try {
      // Verify the exact identity in the native session before warming the scoped rows.
      await this.loadCollection(destination)
      if (this.prefetching.get(key) !== request) return
      await this.load({
        library: identity.library,
        sourceId: identity.sourceId,
        kind: destination.kind === 'album' ? 'tracks' : 'albums',
        album: destination.kind === 'album' ? identity.item : '',
        artist: destination.kind === 'artist' ? identity.item : '',
        search: '',
        offset: 0,
        limit: AGGREGATE_PAGE_SIZE,
      })
    } catch {
      // Opening the page retries the read and reports any error there.
    } finally {
      if (this.prefetching.get(key) === request) this.prefetching.delete(key)
    }
  }

  snapshot(scope: BrowseScope): AggregateCatalogSnapshot<JellyfinItem> | undefined {
    const key = jellyfinScopeKey(scope)
    const retained = this.pages
      .freshEntries()
      .filter(([, entry]) => entry.scope === key && entry.limit === AGGREGATE_PAGE_SIZE)
    const first = retained.find(([, entry]) => entry.offset === 0)?.[1]
    if (!first) return
    const pages: Record<string, JellyfinItem[]> = {}
    const liveIdsByPage: Record<string, string[]> = {}
    const seen = new Set<string>()
    for (const [cacheKey, entry] of retained.sort((a, b) => a[1].offset - b[1].offset)) {
      const ids = entry.page.items.map((item) => item.id)
      if (
        entry.page.revision !== first.page.revision ||
        entry.page.total !== first.page.total ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => seen.has(id))
      ) {
        // An overlap invalidates this result set, even when the total is unchanged.
        this.pages.clearMatching((candidate) => JSON.parse(candidate)[1] === key)
        return undefined
      }
      const index = String(entry.offset / AGGREGATE_PAGE_SIZE)
      for (const id of ids) seen.add(id)
      pages[index] = entry.page.items
      if (first.page.revision === undefined) liveIdsByPage[index] = ids
      this.pages.get(cacheKey)
    }
    return pages['0']
      ? { pages, liveIdsByPage, revision: first.page.revision ?? 0, total: first.page.total }
      : undefined
  }

  clearSource(source: { libraryId: string }): void {
    const sameLibrary = (key: string) => parseJellyfinId(key.split(':')[1])?.library === source.libraryId
    this.pages.clearMatching((key) => JSON.parse(key)[0] === source.libraryId)
    this.collections.clearMatching(sameLibrary)
    this.trackDetails.clearMatching(sameLibrary)
    for (const key of this.prefetching.keys()) if (sameLibrary(key)) this.prefetching.delete(key)
  }

  clear(): void {
    this.prefetching.clear()
    this.pages.clear()
    this.collections.clear()
    this.trackDetails.clear()
    this.clearPlaylists()
  }
}
