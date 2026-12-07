import type { Song } from '~/App'
import { captureCatalogContinuation, MAX_PLAYBACK_CONTEXT_TRACKS } from '~/services/catalog-continuation'
import { AGGREGATE_PAGE_SIZE } from '~/services/library-client'

import { jellyfinSong, parseJellyfinId, type JellyfinItem, type JellyfinPage, type JellyfinQuery } from './model'

/** Keep the preceding tracks for Previous. The queue reads the rest as playback approaches its end. */
export async function loadJellyfinAlbum(
  album: Pick<JellyfinItem, 'id' | 'artwork'>,
  queryItems: (query: JellyfinQuery) => Promise<JellyfinPage>,
  cancelled: () => boolean = () => false,
  selected?: string
) {
  const identity = parseJellyfinId(album.id)
  if (!identity) throw new Error('This album is no longer available. Refresh the library.')
  const query = {
    library: identity.library,
    album: identity.item,
    sourceId: identity.sourceId,
    kind: 'tracks' as const,
    artist: '',
    search: '',
  }
  const songs: Song[] = []
  const seen = new Set<string>()
  let total: number | undefined
  let revision: number | undefined
  while (!cancelled()) {
    const page = await queryItems({ ...query, offset: songs.length, limit: AGGREGATE_PAGE_SIZE })
    if (cancelled()) return
    if (page.total > MAX_PLAYBACK_CONTEXT_TRACKS) throw new Error('This album exceeds the 10,000-track playback limit.')
    if (
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      page.items.length !== Math.min(AGGREGATE_PAGE_SIZE, page.total - songs.length) ||
      (total !== undefined && (total !== page.total || revision !== page.revision))
    )
      throw new Error('The album changed while loading. Try again.')
    total = page.total
    revision = page.revision
    const start = songs.length
    let index = selected ? -1 : 0
    for (const item of page.items) {
      if (item.kind !== 'tracks' || seen.has(item.id)) throw new Error('The album changed while loading. Try again.')
      if (item.id === selected) index = songs.length
      seen.add(item.id)
      songs.push(jellyfinSong(item, album.artwork || item.artwork))
    }
    if (!songs.length) throw new Error('This album has no playable songs.')
    if (index >= 0)
      return {
        songs,
        index,
        continuation: captureCatalogContinuation(
          { kind: 'jellyfin', query, revision },
          total,
          start,
          songs.slice(start)
        ),
      }
    if (songs.length === total) throw new Error('This song is no longer in the album. Refresh the album.')
  }
}
