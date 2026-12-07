import type {
  AggregateCatalogState,
  AlbumSummary,
  ArtistSummary,
  LibraryCatalogState,
  PlaybackTrackView,
  Song,
  StorageNode,
  Store,
} from '~/App'
import { invoke } from '~/services/native-command'

export type { AggregateCatalogState, AlbumSummary, ArtistSummary } from '~/App'

export const LIBRARY_PAGE_SIZE = 100
export const MAX_RETAINED_LIBRARY_PAGES = 5
export const AGGREGATE_PAGE_SIZE = 100
export const MAX_RETAINED_AGGREGATE_PAGES = 5
export const BUILT_IN_COLLECTION_PAGE_SIZE = 100
export const MAX_RETAINED_BUILT_IN_COLLECTION_PAGES = 5

type NativeTrackSort =
  | 'default'
  | 'album'
  | 'artist'
  | 'date'
  | 'date_added'
  | 'favorite'
  | 'sample_rate'
  | 'title'
  | 'track'

export interface TrackQuery {
  album?: string
  artist?: string
  availability?: 'available' | 'unavailable' | 'any'
  codec?: string
  compilation?: boolean
  cursor?: string
  direction: 'asc' | 'desc'
  genre?: string
  limit: number
  minFavoriteRating?: Song['favorRating']
  offset?: number
  pathPrefix?: string
  q: string
  rootId?: number
  sort: NativeTrackSort
  year?: number
}

export type TrackQueryScope = Omit<TrackQuery, 'cursor' | 'offset' | 'limit'>

export type TrackFacet = 'codec' | 'genre' | 'year'

export interface FacetQuery {
  filters: TrackQuery
  kind: TrackFacet
  limit: number
  offset: number
}

export interface FacetItem {
  count: number
  value: string
}

export interface AggregateQuery {
  artist?: string
  direction: 'asc' | 'desc'
  limit: number
  offset: number
  q: string
}

export interface AggregatePage<Item, Metadata = never> {
  items: Item[]
  revision: number
  total: number
  indexing?: boolean
  metadata?: Metadata
}

export interface LiveOffsetPage<Item, Metadata = never> {
  metadata?: Metadata
  kind: 'live'
  indexing?: boolean
  items: Item[]
  itemIds: string[]
  total: number
}

export interface StorageQuery {
  direction: 'asc' | 'desc'
  limit: number
  offset: number
  parent: string
  q: string
  rootId?: number
}

export interface TrackPage {
  items: Song[]
  nextCursor?: string
  revision: number
  total: number
}

export type BuiltInCollectionKind = 'recently_played' | 'most_played' | 'never_played' | 'favorites'

export interface BuiltInCollectionQuery {
  q?: string
  kind: BuiltInCollectionKind
  limit: number
  offset: number
  sourceIds?: string[]
}

export type CollectionTrack = Song | { id: string; sourceId: string }

export interface BuiltInCollectionItem {
  favoriteRating?: 1 | 2
  lastPlayedAt?: string | null
  listenedMs: number
  playCount: number
  track: CollectionTrack
}

export interface BuiltInCollectionPage {
  items: BuiltInCollectionItem[]
  revision: string
  total: number
}

export interface BuiltInCollectionCatalogState {
  error: string
  pages: Record<string, BuiltInCollectionItem[]>
  revision: string
  status: 'loading' | 'ready' | 'error'
  total: number
}

export type BuiltInCollectionPageFetcher = (query: BuiltInCollectionQuery) => Promise<BuiltInCollectionPage>

export type TrackPageFetcher = (query: TrackQuery) => Promise<TrackPage>
export type AggregatePageFetcher<Item> = (query: AggregateQuery) => Promise<AggregatePage<Item>>
export type StoragePageFetcher = (query: StorageQuery) => Promise<AggregatePage<StorageNode>>

export async function resolvePlaybackTracks(trackIds: string[]): Promise<Song[]> {
  const batchSize = 10_000
  if (trackIds.length <= batchSize) return invoke('resolve_playback_tracks', { trackIds })

  const tracks: Song[] = []
  for (let offset = 0; offset < trackIds.length; offset += batchSize) {
    const batch = await invoke<Song[]>('resolve_playback_tracks', {
      trackIds: trackIds.slice(offset, offset + batchSize),
    })
    tracks.push(...batch)
  }
  return tracks
}

export function queryTracks(query: TrackQuery): Promise<TrackPage> {
  return invoke('query_tracks', { query })
}

export function queryBuiltInCollection(query: BuiltInCollectionQuery): Promise<BuiltInCollectionPage> {
  return invoke('query_built_in_collection', { query })
}

export class BuiltInCollectionPager {
  private generation = 0
  private kind: BuiltInCollectionKind = 'recently_played'
  private sourceIds?: string[]
  private q = ''
  private scopeKey = ''
  private refreshKey = ''
  private visiblePages = { start: 0, end: 0 }
  private queue = Promise.resolve()

  constructor(
    private readonly state: BuiltInCollectionCatalogState,
    private readonly fetchPage: BuiltInCollectionPageFetcher = queryBuiltInCollection
  ) {}

  reset(kind: BuiltInCollectionKind, sourceIds?: string[], refreshKey = '', q = ''): Promise<void> {
    const sources = sourceIds && [...new Set(sourceIds)].sort()
    const scopeKey = JSON.stringify([kind, sources, q])
    const sameScope = scopeKey === this.scopeKey
    if (sameScope && refreshKey === this.refreshKey && this.state.status !== 'error') return this.queue
    this.kind = kind
    this.q = q
    this.sourceIds = sources
    this.scopeKey = scopeKey
    this.refreshKey = refreshKey
    const warm = sameScope && this.state.status === 'ready'
    if (!warm) this.visiblePages = { start: 0, end: 0 }
    const { start, end } = this.visiblePages
    return this.enqueueRange(start, end, this.beginQuery(warm), warm)
  }

  reload(): Promise<void> {
    this.scopeKey = ''
    return this.reset(this.kind, this.sourceIds, this.refreshKey, this.q)
  }

  ensureRange(startIndex: number, endIndex: number): Promise<void> {
    if (this.state.status === 'error' || endIndex < 0) return Promise.resolve()
    const startPage = Math.max(0, Math.floor(startIndex / BUILT_IN_COLLECTION_PAGE_SIZE))
    const endPage = Math.max(startPage, Math.floor(endIndex / BUILT_IN_COLLECTION_PAGE_SIZE))
    this.visiblePages = { start: startPage, end: endPage }
    return this.enqueueRange(startPage, endPage, this.generation)
  }

  dispose(): void {
    this.generation += 1
  }

  private enqueueRange(startPage: number, endPage: number, generation: number, revalidate = false): Promise<void> {
    this.queue = this.queue.then(() => this.loadRange(startPage, endPage, generation, revalidate))
    return this.queue
  }

  private async loadRange(startPage: number, endPage: number, generation: number, revalidate: boolean): Promise<void> {
    try {
      for (let pageIndex = startPage; pageIndex <= endPage; pageIndex += 1) {
        if (generation !== this.generation) return
        const refresh = revalidate && pageIndex === startPage
        if (!refresh && this.state.pages[String(pageIndex)]) continue
        if (pageIndex > startPage && pageIndex * BUILT_IN_COLLECTION_PAGE_SIZE >= this.state.total) break
        const page = await this.fetchPage({
          kind: this.kind,
          ...(this.q && { q: this.q }),
          limit: BUILT_IN_COLLECTION_PAGE_SIZE,
          offset: pageIndex * BUILT_IN_COLLECTION_PAGE_SIZE,
          sourceIds: this.sourceIds,
        })
        if (generation !== this.generation) return
        if (page.revision !== this.state.revision) {
          if (!refresh && this.state.revision) return this.enqueueRange(0, 0, this.beginQuery())
          this.state.pages = {}
        }

        this.state.pages[String(pageIndex)] = page.items
        this.state.revision = page.revision
        this.state.total = page.total
      }
      if (generation !== this.generation) return
      this.evictDistantPages(startPage, endPage)
      this.state.error = ''
      this.state.status = 'ready'
    } catch (error) {
      if (generation !== this.generation) return
      this.state.error = libraryErrorMessage(error)
      this.state.status = 'error'
    }
  }

  private beginQuery(warm = false): number {
    this.generation += 1
    this.queue = Promise.resolve()
    this.state.error = ''
    if (!warm) {
      this.state.pages = {}
      this.state.revision = ''
      this.state.status = 'loading'
      this.state.total = 0
    }
    return this.generation
  }

  private evictDistantPages(startPage: number, endPage: number): void {
    const center = (startPage + endPage) / 2
    const retained = Object.keys(this.state.pages)
      .map(Number)
      .sort((left, right) => Math.abs(left - center) - Math.abs(right - center))
      .slice(0, MAX_RETAINED_BUILT_IN_COLLECTION_PAGES)
    const keep = new Set(retained.map(String))
    for (const pageIndex of Object.keys(this.state.pages)) {
      if (!keep.has(pageIndex)) delete this.state.pages[pageIndex]
    }
  }
}

export function builtInCollectionItemAt(
  state: BuiltInCollectionCatalogState,
  index: number
): BuiltInCollectionItem | undefined {
  const pageIndex = Math.floor(index / BUILT_IN_COLLECTION_PAGE_SIZE)
  return state.pages[String(pageIndex)]?.[index % BUILT_IN_COLLECTION_PAGE_SIZE]
}

export function builtInCollectionPageAt(state: BuiltInCollectionCatalogState, index: number) {
  return state.pages[String(Math.floor(index / BUILT_IN_COLLECTION_PAGE_SIZE))]
}

export function collectionSong(track: CollectionTrack, remote: Record<string, PlaybackTrackView>): Song | undefined {
  if (!('sourceId' in track)) return track
  const match = remote[track.id]
  return match?.state === 'ready' ? match.song : undefined
}

export function collectionPlayback(
  items: BuiltInCollectionItem[] | undefined,
  index: number,
  remote: Record<string, PlaybackTrackView>
) {
  const item = items?.[index]
  const song = item && collectionSong(item.track, remote)
  return song && items ? { song, index, trackIds: items.map(({ track }) => track.id) } : undefined
}

export function jellyfinCollectionTrackIds(items: BuiltInCollectionItem[]): string[] {
  return items.flatMap(({ track }) => ('sourceId' in track ? [track.id] : []))
}

export function queryFacets(query: FacetQuery): Promise<AggregatePage<FacetItem>> {
  return invoke('query_facets', { query })
}

export function queryArtists(query: AggregateQuery): Promise<AggregatePage<ArtistSummary>> {
  return invoke('query_artists', { query })
}

export function queryAlbums(query: AggregateQuery): Promise<AggregatePage<AlbumSummary>> {
  return invoke('query_albums', { query })
}

export function queryStorage(query: StorageQuery): Promise<AggregatePage<StorageNode>> {
  return invoke('query_storage', { query })
}

interface OffsetQuery {
  limit: number
  offset: number
}

export type AggregateCatalogSnapshot<Item, Metadata = never> = Pick<
  AggregateCatalogState<Item, Metadata>,
  'pages' | 'total' | 'revision' | 'indexing' | 'metadata'
> & {
  liveIdsByPage?: Record<string, string[]>
}

type OffsetPageFetcher<Item, Query extends OffsetQuery, Metadata> = (
  query: Query
) => Promise<AggregatePage<Item, Metadata> | LiveOffsetPage<Item, Metadata>>

export class OffsetPager<Item, Query extends OffsetQuery, Metadata = never> {
  private previewGeneration?: number
  private readonly liveIdsByPage = new Map<string, string[]>()
  private generation = 0
  private query?: Omit<Query, 'limit' | 'offset'>
  private queryKey = ''
  private queue = Promise.resolve()

  constructor(
    private readonly state: AggregateCatalogState<Item, Metadata>,
    private readonly fetchPage: OffsetPageFetcher<Item, Query, Metadata>
  ) {}

  reset(query: Omit<Query, 'limit' | 'offset'>): Promise<void> {
    const queryKey = JSON.stringify(query)
    if (queryKey === this.queryKey && this.state.status !== 'error') return this.queue
    this.query = query
    this.queryKey = queryKey
    return this.enqueueRange(0, 0, this.beginQuery())
  }

  async previewFirstPage(query: Omit<Query, 'limit' | 'offset'>): Promise<void> {
    if (this.state.status !== 'loading') return
    const generation = this.generation
    const page = await this.fetchPage({ ...query, limit: AGGREGATE_PAGE_SIZE, offset: 0 } as Query)
    if (generation !== this.generation || this.state.status !== 'loading' || !page.items.length) return
    this.previewGeneration = generation
    this.replaceSnapshot({
      pages: { 0: page.items },
      total: page.total,
      metadata: page.metadata,
      revision: 'revision' in page ? page.revision : 0,
    })
    this.state.status = 'refreshing'
  }

  restore(query: Omit<Query, 'limit' | 'offset'>, snapshot: AggregateCatalogSnapshot<Item, Metadata>): void {
    this.generation += 1
    this.query = query
    this.queryKey = JSON.stringify(query)
    this.queue = Promise.resolve()
    this.replaceSnapshot(snapshot)
    this.state.error = ''
    this.state.status = 'ready'
  }

  snapshot(): AggregateCatalogSnapshot<Item, Metadata> {
    return {
      pages: { ...this.state.pages },
      revision: this.state.revision,
      total: this.state.total,
      indexing: this.state.indexing,
      metadata: this.state.metadata,
      liveIdsByPage: Object.fromEntries(this.liveIdsByPage),
    }
  }

  private replaceSnapshot(snapshot: AggregateCatalogSnapshot<Item, Metadata>): void {
    this.liveIdsByPage.clear()
    for (const [key, ids] of Object.entries(snapshot.liveIdsByPage ?? {})) this.liveIdsByPage.set(key, ids)
    this.state.pages = { ...snapshot.pages }
    this.state.revision = snapshot.revision
    this.state.total = snapshot.total
    this.state.indexing = snapshot.indexing
    this.state.metadata = snapshot.metadata
  }

  refresh(
    start: number,
    end: number,
    fetchPage: OffsetPageFetcher<Item, Query, Metadata> = this.fetchPage
  ): Promise<void> {
    if (!this.query) return Promise.resolve()
    const query = this.query
    const generation = ++this.generation
    const fresh: AggregateCatalogState<Item, Metadata> = {
      pages: {},
      status: 'loading',
      error: '',
      revision: 0,
      total: 0,
    }
    const reader = new OffsetPager(fresh, fetchPage)
    this.state.status = this.state.total ? 'refreshing' : 'loading'
    this.state.error = ''
    this.queue = (async () => {
      await reader.reset(query)
      if (generation !== this.generation) return
      if (fresh.status === 'ready' && fresh.total > 0) {
        await reader.ensureRange(Math.min(start, fresh.total - 1), Math.min(end, fresh.total - 1))
      }
      if (generation !== this.generation) return
      if (fresh.status === 'ready') this.replaceSnapshot(reader.snapshot())
      this.state.error = fresh.error
      this.state.status = fresh.status
    })()
    return this.queue
  }

  transition(query: Omit<Query, 'limit' | 'offset'>, start: number, end: number): Promise<void> {
    if (!this.query || !this.state.total) return this.reset(query)
    this.query = query
    this.queryKey = JSON.stringify(query)
    return this.refresh(start, end)
  }

  reload(): Promise<void> {
    if (!this.query) return Promise.resolve()
    this.queryKey = ''
    return this.reset(this.query)
  }

  clear(): void {
    this.query = undefined
    this.queryKey = ''
    this.beginQuery()
  }

  ensureRange(startIndex: number, endIndex: number): Promise<void> {
    if (this.state.status === 'error' || endIndex < 0) return Promise.resolve()
    const startPage = Math.max(0, Math.floor(startIndex / AGGREGATE_PAGE_SIZE))
    const endPage = Math.max(startPage, Math.floor(endIndex / AGGREGATE_PAGE_SIZE))
    return this.enqueueRange(startPage, endPage, this.generation)
  }

  dispose(): void {
    this.generation += 1
  }

  private enqueueRange(startPage: number, endPage: number, generation: number): Promise<void> {
    this.queue = this.queue.then(() => this.loadRange(startPage, endPage, generation))
    return this.queue
  }

  private async loadRange(startPage: number, endPage: number, generation: number): Promise<void> {
    if (!this.query || this.state.status === 'error') return
    try {
      for (let pageIndex = startPage; pageIndex <= endPage; pageIndex += 1) {
        if (generation !== this.generation) return
        if (this.state.pages[String(pageIndex)]) continue
        const page = await this.fetchPage({
          ...this.query,
          limit: AGGREGATE_PAGE_SIZE,
          offset: pageIndex * AGGREGATE_PAGE_SIZE,
        } as Query)
        if (generation !== this.generation) return
        const pageKey = String(pageIndex)
        if (this.previewGeneration === generation) {
          this.previewGeneration = undefined
          this.replaceSnapshot({ pages: {}, total: 0, revision: 0 })
        }
        if ('kind' in page) {
          if (this.state.revision) return this.enqueueRange(0, 0, this.beginQuery())
          this.validateLivePage(pageKey, page)
        } else {
          if (this.liveIdsByPage.size || (this.state.revision && page.revision !== this.state.revision)) {
            return this.enqueueRange(0, 0, this.beginQuery())
          }
          this.state.revision = page.revision
        }

        this.state.indexing = page.indexing
        this.state.metadata = page.metadata
        this.state.pages[pageKey] = page.items
        this.state.total = page.total
      }
      if (generation !== this.generation) return
      this.evictDistantPages(startPage, endPage)
      this.state.error = ''
      this.state.status = 'ready'
    } catch (error) {
      if (generation !== this.generation) return
      this.state.error = libraryErrorMessage(error)
      this.state.status = 'error'
    }
  }

  private validateLivePage(key: string, page: LiveOffsetPage<Item, Metadata>): void {
    const seen = new Set([...this.liveIdsByPage.values()].flat())
    for (const id of page.itemIds) {
      if (seen.has(id)) throw new Error('This library changed while browsing. Refresh to continue.')
      seen.add(id)
    }
    if (page.itemIds.length !== page.items.length || (this.liveIdsByPage.size && page.total !== this.state.total)) {
      throw new Error('This library changed while browsing. Refresh to continue.')
    }
    this.liveIdsByPage.set(key, page.itemIds)
  }

  private beginQuery(): number {
    this.generation += 1
    this.queue = Promise.resolve()
    this.liveIdsByPage.clear()
    this.state.error = ''
    this.state.pages = {}
    this.state.indexing = false
    this.state.metadata = undefined
    this.state.revision = 0
    this.state.status = 'loading'
    this.state.total = 0
    return this.generation
  }

  private evictDistantPages(startPage: number, endPage: number): void {
    const center = (startPage + endPage) / 2
    const retained = Object.keys(this.state.pages)
      .map(Number)
      .sort((left, right) => Math.abs(left - center) - Math.abs(right - center))
      .slice(0, MAX_RETAINED_AGGREGATE_PAGES)
    const keep = new Set(retained.map(String))
    for (const pageIndex of Object.keys(this.state.pages)) {
      if (!keep.has(pageIndex)) {
        delete this.state.pages[pageIndex]
        this.liveIdsByPage.delete(pageIndex)
      }
    }
  }
}

export class AggregatePager<Item> extends OffsetPager<Item, AggregateQuery> {}

export function aggregateItemAt<Item>(
  state: Pick<AggregateCatalogState<Item>, 'pages'>,
  index: number
): Item | undefined {
  const pageIndex = Math.floor(index / AGGREGATE_PAGE_SIZE)
  return state.pages[String(pageIndex)]?.[index % AGGREGATE_PAGE_SIZE]
}

export function catalogQuery(searchTerm: string, sorting: Store['sorting']): TrackQueryScope {
  if (sorting === 'default') return { direction: 'asc', q: searchTerm, sort: 'default' }

  const direction = sorting.endsWith('-desc') ? 'desc' : 'asc'
  const field = sorting.replace(/-(asc|desc)$/, '')
  const sorts: Record<string, NativeTrackSort> = {
    album: 'album',
    artist: 'artist',
    date: 'date',
    'date-added': 'date_added',
    fave: 'favorite',
    hertz: 'sample_rate',
    title: 'title',
    track: 'track',
  }
  return { direction, q: searchTerm, sort: sorts[field] || 'default' }
}

function libraryErrorCode(error: unknown): string {
  if (typeof error === 'object' && error && 'code' in error && typeof error.code === 'string') return error.code
  return ''
}

function libraryErrorMessage(error: unknown): string {
  if (typeof error === 'object' && error && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return 'Jukebox could not load this part of the library.'
}

export class LibraryPager {
  private readonly cursors = new Map<number, string>()
  private generation = 0
  private query: TrackQueryScope = catalogQuery('', 'default')
  private queryKey = ''
  private queue = Promise.resolve()

  constructor(
    private readonly state: LibraryCatalogState,
    private readonly fetchPage: TrackPageFetcher = queryTracks
  ) {}

  reset(searchTerm: string, sorting: Store['sorting'], refresh = false): Promise<void> {
    return this.resetQuery(catalogQuery(searchTerm, sorting), refresh)
  }

  resetQuery(query: TrackQueryScope, refresh = false): Promise<void> {
    const queryKey = JSON.stringify(query)
    if (!refresh && queryKey === this.queryKey && this.state.status !== 'error') return this.queue

    this.query = { ...query }
    this.state.query = this.query
    this.queryKey = queryKey
    return this.enqueueRange(0, 0, this.beginQuery())
  }

  reload(): Promise<void> {
    return this.resetQuery(this.query, true)
  }

  clear(): void {
    this.queryKey = ''
    this.state.query = undefined
    this.beginQuery()
  }

  ensureRange(startIndex: number, endIndex: number): Promise<void> {
    if (this.state.status === 'error' || endIndex < 0) return Promise.resolve()
    const startPage = Math.max(0, Math.floor(startIndex / LIBRARY_PAGE_SIZE))
    const endPage = Math.max(startPage, Math.floor(endIndex / LIBRARY_PAGE_SIZE))
    return this.enqueueRange(startPage, endPage, this.generation)
  }

  dispose(): void {
    this.generation += 1
  }

  private enqueueRange(startPage: number, endPage: number, generation: number): Promise<void> {
    this.queue = this.queue.then(() => this.loadRange(startPage, endPage, generation))
    return this.queue
  }

  private async loadRange(startPage: number, endPage: number, generation: number): Promise<void> {
    try {
      for (let pageIndex = startPage; pageIndex <= endPage; pageIndex += 1) {
        if (generation !== this.generation) return
        if (this.state.pages[String(pageIndex)]) continue
        const cursor = this.cursors.get(pageIndex)
        const page = await this.fetchPage({
          ...this.query,
          cursor: cursor || undefined,
          offset: cursor || pageIndex === 0 ? undefined : pageIndex * LIBRARY_PAGE_SIZE,
          limit: LIBRARY_PAGE_SIZE,
        })
        if (generation !== this.generation) return
        if (this.state.revision && page.revision !== this.state.revision) {
          return this.enqueueRange(0, 0, this.beginQuery())
        }

        this.state.pages[String(pageIndex)] = page.items
        this.state.revision = page.revision
        this.state.total = page.total
        if (page.nextCursor) this.cursors.set(pageIndex + 1, page.nextCursor)
        else this.cursors.delete(pageIndex + 1)
        this.evictDistantPages(startPage, endPage)
      }
      if (generation !== this.generation) return
      this.state.loadedSongCount = Object.values(this.state.pages).reduce((total, page) => total + page.length, 0)
      this.state.error = ''
      this.state.status = 'ready'
    } catch (error) {
      if (generation !== this.generation) return
      if (libraryErrorCode(error) === 'stale_cursor') {
        return this.enqueueRange(0, 0, this.beginQuery())
      }
      this.state.error = libraryErrorMessage(error)
      this.state.status = 'error'
    }
  }

  private beginQuery(): number {
    this.generation += 1
    this.queue = Promise.resolve()
    this.cursors.clear()
    this.state.error = ''
    this.state.loadedSongCount = 0
    this.state.pages = {}
    this.state.revision = 0
    this.state.status = 'loading'
    this.state.total = 0
    return this.generation
  }

  private evictDistantPages(startPage: number, endPage: number): void {
    const center = (startPage + endPage) / 2
    const retained = Object.keys(this.state.pages)
      .map(Number)
      .sort((left, right) => Math.abs(left - center) - Math.abs(right - center))
      .slice(0, MAX_RETAINED_LIBRARY_PAGES)
    const keep = new Set(retained.map(String))
    for (const pageIndex of Object.keys(this.state.pages)) {
      if (!keep.has(pageIndex)) delete this.state.pages[pageIndex]
    }
    for (const cursorIndex of this.cursors.keys()) {
      if (!keep.has(String(cursorIndex - 1))) this.cursors.delete(cursorIndex)
    }
  }
}

export function librarySongAt(state: LibraryCatalogState, index: number): Song | undefined {
  const pageIndex = Math.floor(index / LIBRARY_PAGE_SIZE)
  return state.pages[String(pageIndex)]?.[index % LIBRARY_PAGE_SIZE]
}

export function libraryPlaybackAt(
  state: LibraryCatalogState,
  index: number
): { playlist: Song[]; playlistIndex: number; song: Song } | undefined {
  const playlist = state.pages[String(Math.floor(index / LIBRARY_PAGE_SIZE))]
  const playlistIndex = index % LIBRARY_PAGE_SIZE
  const song = playlist?.[playlistIndex]
  return song ? { playlist, playlistIndex, song } : undefined
}

export async function loadTrackSelection(
  query: TrackQueryScope,
  { fetchPage = queryTracks, signal }: { fetchPage?: TrackPageFetcher; signal?: AbortSignal } = {}
): Promise<Song[]> {
  const songs: Song[] = []
  let cursor: string | undefined

  do {
    if (signal?.aborted) return []
    const page = await fetchPage({ ...query, cursor, limit: LIBRARY_PAGE_SIZE })
    if (signal?.aborted) return []
    songs.push(...page.items)
    cursor = page.nextCursor
  } while (cursor)

  return songs
}
