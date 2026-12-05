import type { Song } from '~/App'
import { groupSong, type GroupQuery, type GroupPage, type GroupWindow } from '~/services/catalog-groups'
import { catalogLayout, catalogRanges, catalogSlot, type CatalogSourceCount } from '~/services/combined-catalog'
import { queryGroupedCatalog } from '~/services/desktop-catalog-groups'
import { jellyfinBrowseCache, jellyfinSong, type JellyfinPage, type JellyfinQuery } from '~/services/jellyfin'
import { queryTracks, type TrackPageFetcher, type TrackQueryScope } from '~/services/library-client'
import { MAX_PLAYBACK_CONTEXT_TRACKS } from '~/services/playback-client'

type LocalOrder = { kind: 'local'; query: TrackQueryScope; revision: number }
type JellyfinOrder = { kind: 'jellyfin'; query: Omit<JellyfinQuery, 'offset' | 'limit'>; revision?: number }
export type SourcePlaybackOrder = LocalOrder | JellyfinOrder
export type CatalogPlaybackSource = CatalogSourceCount & {
  order: SourcePlaybackOrder
  anchor?: { offset: number; id: string }
}
type MixedOrder = { kind: 'mixed'; sources: CatalogPlaybackSource[] }
type GroupOrder = { kind: 'grouped'; query: GroupQuery; revision: number }

export { MAX_PLAYBACK_CONTEXT_TRACKS }
const MAX_PAGE_LIMIT = 100

export class CatalogOrderChanged extends Error {
  constructor() {
    super('The library changed. Select a song to start a new playback order.')
  }
}

export interface CatalogContinuation {
  order: SourcePlaybackOrder | MixedOrder | GroupOrder
  total: number
  anchor: string
  offset: number
}

export function captureCatalogContinuation(
  order: SourcePlaybackOrder | GroupOrder,
  total: number,
  offset: number,
  seed: ReadonlyArray<Song>
): CatalogContinuation | undefined {
  const anchor = seed.at(-1)?.id
  const next = offset + seed.length
  if (!anchor || next >= total) return
  return {
    order: { ...order, query: { ...order.query } } as SourcePlaybackOrder | GroupOrder,
    total,
    offset: next,
    anchor,
  }
}

export function captureMixedContinuation(
  sources: CatalogPlaybackSource[],
  offset: number,
  seed: ReadonlyArray<Song>
): CatalogContinuation | undefined {
  const layout = catalogLayout(sources)
  const next = offset + seed.length
  const anchor = seed.at(-1)?.id
  if (!anchor || next >= layout.total) return
  const bySource = new Map<string, NonNullable<CatalogPlaybackSource['anchor']>>()
  seed.forEach((song, index) => {
    const slot = catalogSlot(layout, offset + index)
    if (slot) bySource.set(slot.id, { id: song.id, offset: slot.offset })
  })
  return {
    order: {
      kind: 'mixed',
      sources: sources.map((source) => ({
        ...source,
        anchor: bySource.get(source.id) ?? source.anchor,
      })),
    },
    total: layout.total,
    offset: next,
    anchor,
  }
}

type ContinuationResult =
  | { state: 'finished'; reason: 'end' | 'limit' }
  | { state: 'page'; songs: Song[]; next?: CatalogContinuation }

export async function readCatalogContinuation(
  continuation: CatalogContinuation,
  contextLength: number,
  {
    readLocal = queryTracks,
    readJellyfin = (query) => jellyfinBrowseCache.load(query),
    readGrouped = queryGroupedCatalog,
  }: {
    readLocal?: TrackPageFetcher
    readJellyfin?: (query: JellyfinQuery) => Promise<JellyfinPage>
    readGrouped?: (query: GroupWindow) => Promise<GroupPage>
  } = {}
): Promise<ContinuationResult> {
  const { order, total, anchor, offset } = continuation
  if (offset >= total) return { state: 'finished', reason: 'end' }
  const remaining = MAX_PLAYBACK_CONTEXT_TRACKS - contextLength
  if (remaining <= 0) return { state: 'finished', reason: 'limit' }

  const count = Math.min(MAX_PAGE_LIMIT - 1, remaining, total - offset)
  if (order.kind === 'grouped') {
    const page = await readGrouped({ ...order.query, offset, limit: count })
    if (page.total !== total || page.revision !== order.revision || page.items.length !== count)
      throw new CatalogOrderChanged()
    const songs = page.items.map((item) => {
      if (item.kind !== 'tracks') throw new CatalogOrderChanged()
      return groupSong(item)
    })
    return { state: 'page', songs, next: captureCatalogContinuation(order, total, offset, songs) }
  }
  const read = async (
    source: SourcePlaybackOrder,
    sourceTotal: number,
    start: number,
    length: number,
    previous?: string
  ) => {
    // Recheck the last known ID when the new window follows an earlier read.
    const window = { offset: start - Number(Boolean(previous)), limit: length + Number(Boolean(previous)) }
    const page =
      source.kind === 'local'
        ? await readLocal({ ...source.query, ...window })
        : await readJellyfin({ ...source.query, ...window }).then((result) => ({
            ...result,
            items: result.items.map((item) => jellyfinSong(item)),
          }))
    if (
      page.total !== sourceTotal ||
      page.revision !== source.revision ||
      (previous && page.items[0]?.id !== previous) ||
      page.items.length !== window.limit
    ) {
      throw new CatalogOrderChanged()
    }
    return previous ? page.items.slice(1) : page.items
  }

  if (order.kind !== 'mixed') {
    const songs = await read(order, total, offset, count, anchor)
    return { state: 'page', songs, next: captureCatalogContinuation(order, total, offset, songs) }
  }

  const layout = catalogLayout(order.sources)
  const ranges = catalogRanges(layout, offset, offset + count - 1)
  const pages = new Map(
    await Promise.all(
      order.sources.flatMap((source) => {
        const range = ranges.get(source.id)
        if (!range) return []
        const previous = source.anchor?.offset === range.start - 1 ? source.anchor.id : undefined
        return [
          read(source.order, source.total, range.start, range.end - range.start + 1, previous).then(
            (songs) => [source.id, { start: range.start, songs }] as const
          ),
        ]
      })
    )
  )
  const songs = Array.from({ length: count }, (_, index) => {
    const slot = catalogSlot(layout, offset + index)
    if (!slot) throw new CatalogOrderChanged()
    const page = pages.get(slot.id)
    const song = page && page.songs[slot.offset - page.start]
    if (!song) throw new CatalogOrderChanged()
    return song
  })
  return { state: 'page', songs, next: captureMixedContinuation(order.sources, offset, songs) }
}
