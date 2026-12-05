import type { Song } from '~/App'

import { jellyfinSong, type JellyfinPage, type JellyfinQuery } from './model'

/** Load a complete album in server disc/track order, independently of browse filters. */
export async function loadJellyfinAlbum(
  library: string,
  album: string,
  artwork: string,
  queryItems: (query: JellyfinQuery) => Promise<JellyfinPage>,
  cancelled: () => boolean = () => false
): Promise<Song[]> {
  if (!library || !album) throw new Error('This album is no longer available. Refresh the library.')
  const songs: Song[] = []
  const seen = new Set<string>()
  let revision: number | undefined
  while (!cancelled()) {
    const page = await queryItems({
      library,
      album,
      kind: 'tracks',
      artist: '',
      search: '',
      offset: songs.length,
      limit: 100,
    })
    if (cancelled()) return []
    if (songs.length && revision !== page.revision) {
      throw new Error('The album changed while loading. Try again.')
    }
    revision = page.revision
    if (!page.items.length) {
      if (songs.length < page.total) throw new Error('Could not load the complete album. Try again.')
      return songs
    }
    for (const item of page.items) {
      if (item.kind !== 'tracks' || seen.has(item.id)) throw new Error('The album changed while loading. Try again.')
      seen.add(item.id)
      songs.push(jellyfinSong(item, artwork || item.artwork))
    }
    if (songs.length >= page.total) return songs
  }
  return []
}
