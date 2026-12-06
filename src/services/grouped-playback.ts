import type { PlaybackRequest, PlaybackSource, Song } from '~/App'

import { captureCatalogContinuation, CatalogOrderChanged } from './catalog-continuation'
import { groupSong, type CatalogCopy, type GroupQuery, type GroupTrack } from './catalog-groups'
import { queryGroupedCatalog } from './desktop-catalog-groups'
import { jellyfinResolveTracks, jellyfinSong } from './jellyfin'
import { AGGREGATE_PAGE_SIZE, resolvePlaybackTracks } from './library-client'

async function resolveGroupCopy(track: GroupTrack, copy: CatalogCopy, fallback: Song) {
  if (copy.id === fallback.id) return fallback
  if (!track.copies.some((candidate) => candidate.id === copy.id && candidate.sourceId === copy.sourceId))
    throw new CatalogOrderChanged()
  const [exact] =
    copy.sourceId === 'local'
      ? await resolvePlaybackTracks([copy.id])
      : (await jellyfinResolveTracks([copy.id])).map((item) => jellyfinSong(item))
  if (!exact || exact.id !== copy.id) throw new Error('This copy is unavailable.')
  return exact
}

interface PlaybackWindow {
  items: GroupTrack[]
  revision: number
  total: number
  start: number
  index: number
  copy?: CatalogCopy
}

export async function firstGroupedPlaybackWindow(query: GroupQuery): Promise<PlaybackWindow> {
  const page = await queryGroupedCatalog({ ...query, view: 'tracks', q: '', offset: 0, limit: AGGREGATE_PAGE_SIZE })
  return {
    items: page.items.filter((item): item is GroupTrack => item.kind === 'tracks'),
    revision: page.revision,
    total: page.total,
    start: 0,
    index: 0,
  }
}

export async function prepareGroupedPlayback(
  query: GroupQuery,
  source: PlaybackSource,
  signal: AbortSignal,
  window?: PlaybackWindow
): Promise<PlaybackRequest | undefined> {
  if (!window) {
    query = { ...query, view: 'tracks', q: '' }
    window = await firstGroupedPlaybackWindow(query)
  }
  if (signal.aborted) return
  const { items, revision, total, start, index, copy } = window
  const songs = items.map(groupSong)
  if (!songs[index]) throw new Error('This collection has no playable songs.')
  if (copy) songs[index] = await resolveGroupCopy(items[index], copy, songs[index])
  if (signal.aborted) return
  return {
    songs,
    index,
    source,
    continuation: captureCatalogContinuation({ kind: 'grouped', query, revision }, total, start, songs),
  }
}
