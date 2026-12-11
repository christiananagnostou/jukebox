import type { JellyfinArtistCredit, Song } from '~/App'

import { parseJellyfinId } from './identity.js'

export { parseJellyfinId } from './identity.js'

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
export interface JellyfinCatalogStatus {
  refreshing: boolean
  indexedLibraries: number
  totalLibraries: number
  revision: number
  error: string | null
}
export interface JellyfinAudioTimeline {
  durationMs: number
  transcodes: boolean
}
export interface JellyfinTrackDetails {
  year: number | null
  disc: number | null
  albumArtist: string | null
  genres: string[]
  studios: string[]
  composers: string[]
  trackNotes: string | null
  albumNotes: string | null
  audio: {
    codec: string | null
    sampleRate: number | null
    bitDepth: number | null
    bitRate: number | null
    channels: number | null
  } | null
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
  audio?: JellyfinAudioTimeline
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
  indexing?: boolean
  revision?: number
}

export interface JellyfinPlaylistSummary {
  matchingTracks?: number
  id: string
  name: string
  kind: 'jellyfin'
}

export type JellyfinPlaylistEntry =
  | { state: 'playable'; trackId: string; entryId?: string }
  | { state: 'unsupported_media' }
  | { state: 'unavailable_track' }

export interface PlaylistSearchHits {
  counts: Record<string, number>
  trackIds: string[]
  incomplete: boolean
}

export interface JellyfinPlaylistDetail {
  canReorder: boolean
  entries: JellyfinPlaylistEntry[]
  revision: string
  tracks: Record<string, JellyfinItem>
}
export type JellyfinPlaylistSlice = Pick<JellyfinPlaylistDetail, 'entries' | 'tracks'> & {
  kind: 'page'
  total: number
  order?: JellyfinPlaylistEntry[]
}
export type JellyfinPlaylistRead = JellyfinPlaylistSlice | { kind: 'complete'; detail: JellyfinPlaylistDetail }

export type JellyfinPlaylistEdit =
  | { kind: 'rename'; name: string; previousName: string }
  | { kind: 'add'; trackId: string }
  | { kind: 'remove'; entryId: string }
  | { kind: 'move'; entryId: string; direction: 'up' | 'down' }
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
    jellyfinAudio: item.audio,
    duration: item.duration,
    trackNumber: item.trackNumber,
    path: '',
    visualsPath: artwork,
    genre: '',
    bpm: 0,
    compilation: 0,
    date: item.year ? String(item.year) : '',
    encoder: '',
    trackTotal: 0,
    codec: item.codec || '',
    sampleRate: '',
    side: 0,
    startTime: 0,
    favorRating: 0,
    dateAdded: '',
  }
}
