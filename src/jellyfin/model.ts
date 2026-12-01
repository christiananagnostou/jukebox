import type { JellyfinArtistCredit, Song } from '~/App'

export interface JellyfinLibrary {
  id: string
  name: string
  sourceId: string
}
export interface JellyfinStatus {
  connected: boolean
  mobileEnabled: boolean
  warning?: string | null
}
export interface JellyfinItem {
  id: string
  name: string
  kind: 'tracks' | 'albums' | 'artists'
  album: string
  artist: string
  artists?: JellyfinArtistCredit[]
  albumId?: string
  duration: string
  trackNumber: number
  year?: number
  codec?: string
  artwork?: string
}
export interface JellyfinQuery {
  library: string
  sourceId?: string
  descending?: boolean
  kind: JellyfinItem['kind']
  search: string
  album: string
  artist: string
  offset: number
  limit: number
}
export interface JellyfinPage {
  items: JellyfinItem[]
  total: number
}

export interface JellyfinPlaylistSummary {
  id: string
  name: string
  kind: 'jellyfin'
}

export type JellyfinPlaylistEntry =
  { state: 'playable'; trackId: string } | { state: 'unsupported_media' } | { state: 'unavailable_track' }

export interface JellyfinPlaylistDetail {
  entries: JellyfinPlaylistEntry[]
  revision: string
  tracks: Record<string, JellyfinItem>
}
export function parseJellyfinId(id: string | undefined) {
  const match = /^jf_([a-f0-9]{16}(?:[a-f0-9]{16})?)_([a-fA-F0-9-]{1,64})_([a-fA-F0-9-]{1,64})$/.exec(id || '')
  return match
    ? {
        binding: match[1].length === 32 ? ('account' as const) : ('legacySession' as const),
        key: match[1],
        library: match[2],
        item: match[3],
      }
    : undefined
}

export const jellyfinItemId = (id: string) => parseJellyfinId(id)?.item || ''
export const jellyfinError = (error: unknown) =>
  typeof error === 'object' && error && 'message' in error && typeof error.message === 'string'
    ? error.message
    : 'Could not connect to Jellyfin. Try again.'
export function jellyfinSong(item: JellyfinItem, artwork = item.artwork || ''): Song {
  return {
    id: item.id,
    title: item.name,
    file: item.name,
    album: item.album,
    artist: item.artist,
    jellyfinAlbumId: item.albumId,
    jellyfinArtists: item.artists,
    duration: item.duration,
    trackNumber: item.trackNumber,
    path: '',
    visualsPath: artwork,
    genre: '',
    bpm: 0,
    compilation: 0,
    date: '',
    encoder: '',
    trackTotal: 0,
    codec: item.codec || 'mp3',
    sampleRate: '',
    side: 0,
    startTime: 0,
    favorRating: 0,
    dateAdded: '',
  }
}
