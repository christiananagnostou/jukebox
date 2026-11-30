import type { JellyfinItem, JellyfinQuery, JellyfinPage } from './model'
import type { AggregatePage, AggregateQuery } from '~/services/library-client'

export type JellyfinBrowseContext = Omit<JellyfinQuery, 'offset' | 'limit'> & {
  albumName: string
  artistName: string
  scrollTop: number
}

export interface JellyfinDisplayItem extends JellyfinItem {
  artwork: string
}

export function captureBrowseContext(state: JellyfinBrowseContext): JellyfinBrowseContext {
  const { library, kind, search, album, artist, albumName, artistName, scrollTop } = state
  return { library, kind, search, album, artist, albumName, artistName, scrollTop }
}

export function applyBrowseSearch(state: JellyfinBrowseContext & { restoreTop: number }, search: string): boolean {
  if (state.search === search) return false
  state.search = search
  state.scrollTop = 0
  state.restoreTop = 0
  return true
}

// Capture scope once per controller: old responses cannot leak into a new view.
export function jellyfinPageFetcher(
  scope: JellyfinBrowseContext,
  revision: number,
  queryItems: (query: JellyfinQuery) => Promise<JellyfinPage>,
  artworkUrls: (ids: string[]) => Promise<string[]>
): (query: AggregateQuery) => Promise<AggregatePage<JellyfinDisplayItem>> {
  const context = captureBrowseContext(scope)
  return async ({ offset, limit }) => {
    const page = await queryItems({
      library: context.library,
      kind: context.kind,
      search: context.search,
      album: context.album,
      artist: context.artist,
      offset,
      limit,
    })
    const art = context.kind === 'artists' ? [] : await artworkUrls(page.items.map((item) => item.id))
    return {
      items: page.items.map((item, index) => ({ ...item, artwork: art[index] || '' })),
      total: page.total,
      revision,
    }
  }
}
