import {
  libraryDestinationParameters,
  parseGroupDestination,
  parseJellyfinDestination,
  parseLibraryDestination,
} from './library-destination'

export const CATALOG_SEARCH_KEY = 'catalog'
export const LIBRARY_SEARCH_DELAY_MS = 120
export const LIBRARY_SEARCH_MAX_LENGTH = 256

export function normalizeCatalogSearch(value: string): string {
  return value.trim().replace(/\s+/gu, ' ')
}

interface SearchScope {
  key: string
  placeholder: string
}

export function librarySearchScope(url: URL): SearchScope | undefined {
  const path = url.pathname.replace(/\/$/, '')
  if (path === '/songs' || path === '/albums' || path === '/artists' || path === '/jellyfin')
    return { key: CATALOG_SEARCH_KEY, placeholder: 'Search your library' }
  if (path === '/storage') return { key: CATALOG_SEARCH_KEY, placeholder: 'Search tracks on this device' }
  if (path === '/playlists') return { key: CATALOG_SEARCH_KEY, placeholder: 'Search playlists and their tracks' }

  for (const kind of ['album', 'artist'] as const) {
    const placeholder = kind === 'album' ? 'Search this album' : 'Search this artist'
    if (path === `/${kind}s/view`) {
      const group = parseGroupDestination(url, kind)
      if (group) return { key: JSON.stringify(group), placeholder }
    }
    if (path === `/jellyfin/${kind}` || path === `/${kind}s/view`) {
      const entity = parseJellyfinDestination(url, kind)
      if (entity) return { key: `jellyfin:${kind}:${entity.id}`, placeholder }
    }
    if (path === `/${kind}s/view`) {
      const entity = parseLibraryDestination(libraryDestinationParameters(url), kind)
      if (entity) return { key: JSON.stringify(entity), placeholder }
    }
  }
}
