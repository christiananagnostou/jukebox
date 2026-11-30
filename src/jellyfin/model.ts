import type { Song } from '~/App'

export interface JellyfinLibrary {
  id: string
  name: string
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
  duration: string
  trackNumber: number
  year?: number
  codec?: string
  artwork?: string
}
export interface JellyfinQuery {
  library: string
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
export const jellyfinItemId = (id: string) => /^jf_[a-f0-9]{16}_[a-fA-F0-9-]+_([a-fA-F0-9-]+)$/.exec(id)?.[1] || ''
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
