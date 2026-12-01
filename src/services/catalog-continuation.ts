import type { LibraryCatalogState, PlaybackRequest, Song } from '~/App'
import { jellyfinBrowseCache, jellyfinSong, type JellyfinPage, type JellyfinQuery } from '~/services/jellyfin'
import { libraryPlaybackAt, queryTracks, type TrackPageFetcher, type TrackQueryScope } from '~/services/library-client'

type LocalOrder = { kind: 'local'; query: TrackQueryScope; revision: number }
type JellyfinOrder = { kind: 'jellyfin'; query: Omit<JellyfinQuery, 'offset' | 'limit'> }

export const MAX_PLAYBACK_CONTEXT_TRACKS = 10_000
const MAX_PAGE_LIMIT = 100

export class CatalogOrderChanged extends Error {
  constructor() {
    super('The library changed. Select a song to start a new playback order.')
  }
}

export interface CatalogContinuation {
  order: LocalOrder | JellyfinOrder
  total: number
  anchor: string
  offset: number
}

export function captureCatalogContinuation(
  order: CatalogContinuation['order'],
  total: number,
  offset: number,
  seed: ReadonlyArray<Song>
): CatalogContinuation | undefined {
  const anchor = seed.at(-1)?.id
  const next = offset + seed.length
  if (!anchor || next >= total) return
  const captured =
    order.kind === 'local' ? { ...order, query: { ...order.query } } : { ...order, query: { ...order.query } }
  return { order: captured, total, offset: next, anchor }
}

export function localCatalogPlayback(
  catalog: LibraryCatalogState,
  index: number
): Extract<PlaybackRequest, { songs: Song[] }> | undefined {
  const selection = libraryPlaybackAt(catalog, index)
  if (!selection) return
  return {
    index: selection.playlistIndex,
    songs: selection.playlist.map((song) => ({ ...song })),
    source: { kind: 'library', label: 'Library' },
    continuation: catalog.query
      ? captureCatalogContinuation(
          { kind: 'local', query: catalog.query, revision: catalog.revision },
          catalog.total,
          index - selection.playlistIndex,
          selection.playlist
        )
      : undefined,
  }
}

type ContinuationResult =
  { state: 'finished'; reason: 'end' | 'limit' } | { state: 'page'; songs: Song[]; next?: CatalogContinuation }

export async function readCatalogContinuation(
  continuation: CatalogContinuation,
  contextLength: number,
  {
    readLocal = queryTracks,
    readJellyfin = (query) => jellyfinBrowseCache.load(query),
  }: {
    readLocal?: TrackPageFetcher
    readJellyfin?: (query: JellyfinQuery) => Promise<JellyfinPage>
  } = {}
): Promise<ContinuationResult> {
  const { order, total, anchor, offset } = continuation
  if (offset >= total) return { state: 'finished', reason: 'end' }
  const remaining = MAX_PLAYBACK_CONTEXT_TRACKS - contextLength
  if (remaining <= 0) return { state: 'finished', reason: 'limit' }

  // Include the last confirmed ID to catch a moved live offset at an unchanged total.
  const window = { offset: offset - 1, limit: Math.min(MAX_PAGE_LIMIT, remaining + 1, total - offset + 1) }
  const page =
    order.kind === 'local'
      ? await readLocal({ ...order.query, ...window })
      : await readJellyfin({ ...order.query, ...window }).then((result) => ({
          ...result,
          items: result.items.map((item) => jellyfinSong(item)),
          revision: undefined,
        }))
  if (
    page.total !== total ||
    (order.kind === 'local' && page.revision !== order.revision) ||
    page.items[0]?.id !== anchor ||
    page.items.length !== window.limit
  ) {
    throw new CatalogOrderChanged()
  }
  const songs = page.items.slice(1)
  return { state: 'page', songs, next: captureCatalogContinuation(order, total, offset, songs) }
}
