import type { Song } from '~/App'
import type { BuiltInCollectionKind } from '~/services/library-client'
import { invoke } from '~/services/native-command'
import { evictDistantPages, itemAt, pageRange } from '~/services/page-window'
import { getErrorMessage } from '~/utils/Errors'

export interface PlaylistSummary {
  matchingTracks?: number
  createdAt: string
  entryCount: number
  id: string
  kind: 'manual' | 'smart'
  name: string
  updatedAt: string
}

export interface PlaylistEntry extends Partial<
  Pick<Song, 'trackNumber' | 'date' | 'dateAdded' | 'sampleRate' | 'favorRating' | 'duration'>
> {
  addedAt: string
  album: string
  artist: string
  availability: 'available' | 'unavailable' | 'missing' | 'unverified'
  id: string
  playlistId: string
  position: number
  songId: string
  sourceId: string
  title: string
}

export type BuiltInMatches = Record<BuiltInCollectionKind, number>
export interface PlaylistPage<Item, Metadata = never> {
  items: Item[]
  total: number
  metadata?: Metadata
}

export interface PlaylistMutation {
  affected: number
}

export type PlaylistMoveDirection = 'up' | 'down'

export function validPlaylistName(value: string): boolean {
  const normalized = value.trim()
  const hasControlCharacter = [...normalized].some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })
  return Boolean(normalized && [...normalized].length <= 200 && !hasControlCharacter)
}

export function isManualPlaylistKind(kind: string): kind is 'manual' {
  return kind === 'manual'
}

export interface PlaylistPageQuery {
  limit: number
  offset: number
}

export interface PlaylistListFilter {
  jellyfinSources?: string[]
  q?: string
  sourceIds?: string[]
}

export interface PlaylistEntryFilter {
  q?: string
  jellyfinSources?: string[]
}

export interface PlaylistPlayback {
  entryIds: string[]
  trackIds: string[]
  index: number
  limited: boolean
}

export interface PlaylistCatalogState<Item, Metadata = never> {
  metadata?: Metadata
  error: string
  pages: Record<string, Item[]>
  status: 'loading' | 'ready' | 'error'
  total: number
}

const PLAYLIST_PAGE_SIZE = 50
export const PLAYLIST_ENTRY_PAGE_SIZE = 100

export type PlaylistPageFetcher = (
  query: PlaylistPageQuery & PlaylistListFilter
) => Promise<PlaylistPage<PlaylistSummary, BuiltInMatches>>
export type PlaylistEntryPageFetcher = (
  playlistId: string,
  query: PlaylistPageQuery & PlaylistEntryFilter
) => Promise<PlaylistPage<PlaylistEntry>>

export function createPlaylist(name: string): Promise<PlaylistSummary> {
  return invoke('create_playlist', { name })
}

export function listPlaylists(
  query: PlaylistPageQuery & PlaylistListFilter
): Promise<PlaylistPage<PlaylistSummary, BuiltInMatches>> {
  return invoke('list_playlists', { query })
}

export function renamePlaylist(playlistId: string, name: string): Promise<PlaylistSummary> {
  return invoke('rename_playlist', { playlistId, name })
}

export function deletePlaylist(playlistId: string): Promise<PlaylistMutation> {
  return invoke('delete_playlist', { playlistId })
}

export function duplicatePlaylist(playlistId: string, name: string): Promise<PlaylistSummary> {
  return invoke('duplicate_playlist', { playlistId, name })
}

export function addPlaylistEntries(playlistId: string, songIds: string[]): Promise<PlaylistMutation> {
  return invoke('add_playlist_entries', { playlistId, songIds })
}

export function listPlaylistEntries(
  playlistId: string,
  query: PlaylistPageQuery & PlaylistEntryFilter
): Promise<PlaylistPage<PlaylistEntry>> {
  return invoke('list_playlist_entries', { playlistId, query })
}

export function getPlaylistPlayback(playlistId: string, entryId: string): Promise<PlaylistPlayback> {
  return invoke('get_playlist_playback', { playlistId, entryId })
}

export function removePlaylistEntries(playlistId: string, entryIds: string[]): Promise<PlaylistMutation> {
  return invoke('remove_playlist_entries', { playlistId, entryIds })
}

export function movePlaylistEntry(
  playlistId: string,
  entryId: string,
  direction: PlaylistMoveDirection
): Promise<PlaylistMutation> {
  return invoke('move_playlist_entry', { direction, entryId, playlistId })
}

type ScopedPageFetcher<Item, Scope, Metadata> = (
  scope: Scope,
  query: PlaylistPageQuery
) => Promise<PlaylistPage<Item, Metadata>>

export abstract class BoundedPlaylistPager<Item, Scope, Metadata = never> {
  protected readonly serializeQueries: boolean = false
  protected readonly errorFallback?: string
  private generation = 0
  private lastEndPage = 0
  private lastStartPage = 0
  private scope?: Scope
  private scopeKey = ''
  private queue = Promise.resolve()

  constructor(
    private readonly state: PlaylistCatalogState<Item, Metadata>,
    private readonly pageSize: number,
    private readonly fetchPage: ScopedPageFetcher<Item, Scope, Metadata>
  ) {}

  protected resetScope(scope: Scope | undefined, scopeKey: string): Promise<void> {
    if (scopeKey === this.scopeKey && this.state.status !== 'error') return this.queue
    this.scope = scope
    this.scopeKey = scopeKey
    this.lastStartPage = 0
    this.lastEndPage = 0
    return this.enqueueRange(0, 0, this.beginQuery())
  }

  reload(): Promise<void> {
    if (this.scope === undefined) return Promise.resolve()
    return this.enqueueRange(this.lastStartPage, this.lastEndPage, this.beginQuery())
  }

  clear(): void {
    this.scope = undefined
    this.scopeKey = ''
    this.lastStartPage = 0
    this.lastEndPage = 0
    this.beginQuery()
  }

  ensureRange(startIndex: number, endIndex: number): Promise<void> {
    if (this.state.status === 'error' || endIndex < 0) return Promise.resolve()
    const [startPage, endPage] = pageRange(startIndex, endIndex, this.pageSize)
    this.lastStartPage = startPage
    this.lastEndPage = endPage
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
    if (this.scope === undefined) return
    try {
      for (let pageIndex = startPage; pageIndex <= endPage; pageIndex += 1) {
        if (generation !== this.generation) return
        if (this.state.pages[String(pageIndex)]) continue
        const page = await this.fetchPage(this.scope, {
          limit: this.pageSize,
          offset: pageIndex * this.pageSize,
        })
        if (generation !== this.generation) return
        if (pageIndex === 0 && ('metadata' in page || 'metadata' in this.state)) {
          this.state.metadata = page.metadata
        }
        this.state.pages[String(pageIndex)] = page.items
        this.state.total = page.total
      }
      if (generation !== this.generation) return
      evictDistantPages(this.state.pages, startPage, endPage)
      this.state.error = ''
      this.state.status = 'ready'
    } catch (error) {
      if (generation !== this.generation) return
      this.state.error = playlistErrorMessage(error, this.errorFallback)
      this.state.status = 'error'
    }
  }

  private beginQuery(): number {
    this.generation += 1
    if (!this.serializeQueries) this.queue = Promise.resolve()
    this.state.error = ''
    this.state.pages = {}
    if ('metadata' in this.state) this.state.metadata = undefined
    this.state.status = 'loading'
    this.state.total = 0
    return this.generation
  }
}

export class PlaylistPager extends BoundedPlaylistPager<PlaylistSummary, PlaylistListFilter, BuiltInMatches> {
  constructor(
    state: PlaylistCatalogState<PlaylistSummary, BuiltInMatches>,
    fetchPage: PlaylistPageFetcher = listPlaylists
  ) {
    super(state, PLAYLIST_PAGE_SIZE, (filter, query) => fetchPage({ ...query, ...filter }))
  }

  reset(filter: PlaylistListFilter = {}, revision = ''): Promise<void> {
    return this.resetScope(filter, JSON.stringify([filter, revision]))
  }
}

export class PlaylistEntryPager extends BoundedPlaylistPager<
  PlaylistEntry,
  { playlistId: string; filter: PlaylistEntryFilter }
> {
  constructor(state: PlaylistCatalogState<PlaylistEntry>, fetchPage: PlaylistEntryPageFetcher = listPlaylistEntries) {
    super(state, PLAYLIST_ENTRY_PAGE_SIZE, ({ playlistId, filter }, query) =>
      fetchPage(playlistId, { ...query, ...filter })
    )
  }

  reset(playlistId: string, filter: PlaylistEntryFilter = {}): Promise<void> {
    const scope = { playlistId, filter }
    return this.resetScope(scope, JSON.stringify(scope))
  }
}

export function playlistAt(
  state: Pick<PlaylistCatalogState<PlaylistSummary>, 'pages'>,
  index: number
): PlaylistSummary | undefined {
  return itemAt(state, index, PLAYLIST_PAGE_SIZE)
}

export function playlistEntryAt(state: PlaylistCatalogState<PlaylistEntry>, index: number): PlaylistEntry | undefined {
  return itemAt(state, index, PLAYLIST_ENTRY_PAGE_SIZE)
}

export function playlistErrorMessage(
  error: unknown,
  fallback = 'Jukebox could not load this part of the playlist.'
): string {
  return getErrorMessage(error, fallback)
}
