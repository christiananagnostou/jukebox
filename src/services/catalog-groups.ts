import type { Song } from '~/App'
import { jellyfinSong, type JellyfinItem } from '~/jellyfin/model'

import type { TrackQueryScope } from './library-client'
import type { MusicSource } from './music-sources'

export type GroupView = 'artists' | 'albums' | 'tracks'
export type GroupCollection = { kind: 'artist'; id: string } | { kind: 'album'; id: string; copyId?: string }

export interface CatalogCopy {
  id: string
  sourceId: string
}

interface GroupArtist {
  kind: 'artists'
  id: string
  name: string
  albumCount: number
  trackCount: number
}

export interface GroupAlbum {
  kind: 'albums'
  id: string
  name: string
  artist: string
  artistId?: string | null
  year?: number | null
  trackCount: number
  copies: CatalogCopy[]
  cover?: string | null
  coverTrack?: string | null
}

export interface GroupTrack {
  kind: 'tracks'
  id: string
  track: Song | JellyfinItem
  artistId?: string | null
  albumId?: string | null
  albumCopyId?: string | null
  copies: CatalogCopy[]
}

export interface GroupHeading {
  name: string
  artist: string
  artistId?: string | null
  copies: CatalogCopy[]
}

export type GroupItem = GroupArtist | GroupAlbum | GroupTrack

export type ListenShelf = 'shuffle' | 'rediscover' | 'barelyPlayed' | 'unplayed'
export type ListenStation = 'favorites' | 'familiar' | 'blend' | 'deepCuts' | 'unplayed'
export type ListenQuery =
  | { kind: 'crate'; shelf: ListenShelf; seed: number }
  | { kind: 'radio'; station: ListenStation; seed: number }
  | { kind: 'rewind'; session?: number }

export interface ListenSession {
  id: number
  startedAt: string
  listenedMs: number
  count: number
}

export interface GroupQuery extends Pick<TrackQueryScope, 'sort' | 'direction' | 'q'> {
  sourceIds: string[]
  view: GroupView
  collection?: GroupCollection
  listen?: ListenQuery
  collapse: boolean
}

export type GroupWindow = GroupQuery & { offset: number; limit: number }

export interface GroupPage {
  items: GroupItem[]
  total: number
  revision: number
  indexing: boolean
  sourceUnavailable: boolean
  collapse: boolean
  collection: GroupHeading | null
  sessions?: ListenSession[]
}

export function groupSong(item: GroupTrack): Song {
  return 'kind' in item.track ? jellyfinSong(item.track) : item.track
}

export function describeCopies(copies: readonly CatalogCopy[], sources: readonly MusicSource[]) {
  const labels = new Map(sources.map(({ id, label }) => [id, label]))
  return copies.map((copy, index) => {
    const label = labels.get(copy.sourceId) ?? (copy.sourceId === 'local' ? 'On this device' : 'Jellyfin')
    if (copies.filter(({ sourceId }) => sourceId === copy.sourceId).length < 2) return { ...copy, label }
    const number = copies.slice(0, index + 1).filter(({ sourceId }) => sourceId === copy.sourceId).length
    return { ...copy, label: `${label} · Copy ${number}` }
  })
}
