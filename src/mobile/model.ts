import { createPlayerState, normalizeTrack } from '../../src-tauri/src/remote_access/player-core.js'
import type { PlayerTrack } from '../../src-tauri/src/remote_access/player-core.js'
import { parseJellyfinId, type JellyfinItem } from '../jellyfin/model'
import type { GroupDestination, LibraryDestination } from '../services/library-destination'
import type { CatalogCopy } from '../services/catalog-groups'
import { createMusicSources, LOCAL_SOURCE } from '../services/music-sources'
import type { MusicSource } from '../services/music-sources'

export type { PlayerTrack }
export type View = 'tracks' | 'albums' | 'artists'
export type Recovery = 'retry' | 'skip' | 'remove'
export interface Feedback {
  heading: string
  message: string
  actions: Recovery[]
}
export interface Album {
  name: string
  value: string
  artist: string
  artistValue: string
  date: string
  trackCount: number
  isCompilation?: boolean
}
export interface Artist {
  name: string
  value: string
  albumCount: number
  trackCount: number
}
export type BrowseLocation =
  | { kind: 'catalog' }
  | { kind: 'source'; sourceId: string }
  | { kind: 'collection'; destination: LibraryDestination; label: string }

export type CatalogRow =
  | { kind: 'tracks'; key: string; track: PlayerTrack; copies?: CatalogCopy[]; showSource?: boolean }
  | {
      kind: 'albums'
      key: string
      album: Album
      group?: GroupDestination
      copies?: CatalogCopy[]
      cover?: string
      showSource?: boolean
    }
  | { kind: 'artists'; key: string; artist: Artist; group?: GroupDestination }

export interface BrowsePage {
  rows: CatalogRow[]
  next: string | null
  revision: string
  total?: number
  offline: boolean
  indexing?: boolean
  sourceUnavailable?: boolean
  copies?: CatalogCopy[]
  grouped?: boolean
}

export type SectionRead =
  | { state: 'loading' }
  | { state: 'ready' | 'paging' | 'refreshing'; page: BrowsePage }
  | { state: 'error'; message: string; retry: 'refresh' | 'append'; page?: BrowsePage }

export interface SourceSection {
  source: CatalogSource
  read: SectionRead
}

export type CatalogSource = MusicSource | { kind: 'grouped'; id: 'grouped'; label: string; sources: MusicSource[] }

export interface LibraryModel {
  sources: ReturnType<typeof createMusicSources>
  location: BrowseLocation
  view: View
  search: string
  query: string
  generation: number
  sections: SourceSection[]
}

export const initialLibrary = (): LibraryModel => ({
  sources: createMusicSources(),
  location: { kind: 'catalog' },
  view: 'albums',
  search: '',
  query: '',
  generation: 0,
  sections: [],
})
export const initialPlayer = () => ({
  queue: createPlayerState(),
  active: null as PlayerTrack | null,
  paused: true,
  position: 0,
  duration: 0,
  ready: false,
  canLoadMore: false,
  scrubbing: false,
  preview: 0,
  feedback: { heading: 'Now playing', message: '', actions: [] } as Feedback,
  offline: 'available' as 'available' | 'saved' | 'saving' | 'unavailable',
})
export type PlayerModel = ReturnType<typeof initialPlayer>
export function mobileJellyfinTrack(item: JellyfinItem): PlayerTrack {
  if (item.kind !== 'tracks' || !parseJellyfinId(item.id)) throw new TypeError('Invalid Jellyfin track.')
  return normalizeTrack({
    id: item.id,
    file: '',
    title: item.name,
    artist: item.artist,
    album: item.album,
    duration: item.duration,
    codec: item.codec || 'mp3',
    remoteState: 'authorized',
    jellyfinAlbumId: item.albumId,
    jellyfinArtists: item.artists,
  })
}
export const trackArtwork = (track: PlayerTrack | null) =>
  !track || track.remoteState === 'unverified'
    ? ''
    : `/api/${parseJellyfinId(track.id) ? 'jellyfin' : 'tracks'}/${encodeURIComponent(track.id)}/artwork`
export const streamUrl = (track: PlayerTrack) =>
  `/api/${parseJellyfinId(track.id) ? 'jellyfin' : 'tracks'}/${encodeURIComponent(track.id)}/stream`
export const albumArtwork = (album: Album, source: MusicSource) =>
  source.kind === 'jellyfin'
    ? `/api/jellyfin/${encodeURIComponent(album.value)}/artwork`
    : `/api/artwork?${new URLSearchParams({
        album: album.value,
        ...(album.isCompilation !== undefined ? { compilation: String(album.isCompilation) } : {}),
        ...(album.artistValue ? { artist: album.artistValue } : {}),
      })}`
export const formatTime = (seconds: number) => {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`
}
export const detail = (values: string[], fallback = '') => values.filter(Boolean).join(' · ') || fallback
export const libraryTitle = (state: LibraryModel) =>
  state.view === 'tracks' ? 'Songs' : state.view === 'albums' ? 'Albums' : 'Artists'

export function destinationSourceId(destination: LibraryDestination) {
  if ('group' in destination) return 'grouped'
  if (!('source' in destination)) return LOCAL_SOURCE.id
  const id = parseJellyfinId(destination.id)
  return id ? `jf_${id.key}_${id.library}` : undefined
}
