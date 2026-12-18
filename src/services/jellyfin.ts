import { listen } from '@tauri-apps/api/event'

import type { Song } from '~/App'
import { JellyfinBrowseCache } from '~/jellyfin/browse'
import type {
  JellyfinItem,
  JellyfinTrackDetails,
  JellyfinLibrary,
  JellyfinStatus,
  JellyfinCatalogStatus,
  JellyfinQuery,
  JellyfinPage,
  JellyfinPlaylistDetail,
  JellyfinPlaylistRead,
  JellyfinPlaylistSlice,
  JellyfinPlaylistEntry,
  JellyfinPlaylistEdit,
  JellyfinPlaylistSummary,
  PlaylistSearchHits,
} from '~/jellyfin/model'
import { invoke } from '~/services/native-command'

import { JellyfinConnectionHealth, jellyfinFailureCode } from './jellyfin-health'
import type { LiveOffsetPage } from './library-client'
import type { JellyfinDestination } from './library-destination'
import type { PlaylistPage, PlaylistPageQuery, PlaylistSummary } from './playlist-client'
export * from '~/jellyfin/model'

type SessionEvent = 'changing' | 'settled' | 'expired'
type ConnectionChange = { state: 'idle' | 'changing'; revision: number }
let connection: ConnectionChange = { state: 'idle', revision: 0 }
const sessionListeners = new Set<(event: SessionEvent) => void>()

function publishSessionEvent(event: SessionEvent): void {
  if (event !== 'settled') jellyfinHealth.reset(event === 'expired' ? 'expired' : 'unknown')
  jellyfinBrowseCache.clear()
  for (const listener of sessionListeners) listener(event)
}

export function subscribeJellyfinSession(listener: (event: SessionEvent) => void): () => void {
  sessionListeners.add(listener)
  return () => sessionListeners.delete(listener)
}

function disconnected() {
  return { code: 'disconnected', message: 'Reconnect Jellyfin in Library settings.' }
}

async function readSession<Result>(read: () => Promise<Result>): Promise<Result> {
  const started = connection
  if (started.state === 'changing') throw disconnected()
  try {
    const result = await read()
    if (connection.revision !== started.revision) throw disconnected()
    return result
  } catch (error) {
    if (connection.revision === started.revision && jellyfinFailureCode(error) === 'unavailable') {
      void jellyfinHealth.check()
    }
    if (
      connection.revision === started.revision &&
      typeof error === 'object' &&
      error &&
      'code' in error &&
      error.code === 'expired'
    ) {
      connection = { state: 'idle', revision: started.revision + 1 }
      publishSessionEvent('expired')
    }
    throw error
  }
}

export const jellyfinLibraries = () => readSession(() => invoke<JellyfinLibrary[]>('jellyfin_libraries'))
export const jellyfinCatalogStatus = () => readSession(() => invoke<JellyfinCatalogStatus>('jellyfin_catalog_status'))
export const jellyfinRefreshCatalog = () => readSession(() => invoke<JellyfinCatalogStatus>('jellyfin_refresh_catalog'))

export type JellyfinCatalogEvent = 'status' | 'published' | 'failed' | 'accessChanged'
export const subscribeJellyfinCatalog = (handle: (event: JellyfinCatalogEvent) => void) =>
  listen<JellyfinCatalogEvent>('jellyfin-catalog://changed', ({ payload }) => handle(payload))

export const jellyfinResolveTracks = (trackIds: string[]) =>
  readSession(() => invoke<JellyfinItem[]>('jellyfin_resolve_tracks', { trackIds }))
export const jellyfinTrackDetails = (id: string, albumId?: string) =>
  readSession(() =>
    jellyfinBrowseCache.playerDetails(id, albumId, () =>
      invoke<JellyfinTrackDetails>('jellyfin_track_details', { id, albumId })
    )
  )
export const jellyfinFavoriteRating = (id: string) =>
  readSession(() => invoke<Song['favorRating']>('get_jellyfin_favorite_rating', { id }))
export const setJellyfinFavoriteRating = (id: string, rating: Song['favorRating']) =>
  readSession(() => invoke<void>('update_jellyfin_favorite_rating', { id, rating }))
const jellyfinQuery = (query: JellyfinQuery) => readSession(() => invoke<JellyfinPage>('jellyfin_query', { query }))
const jellyfinCollection = ({ id, kind }: JellyfinDestination) =>
  readSession(() => invoke<JellyfinItem>('jellyfin_collection', { id, kind }))
export function searchJellyfinPlaylistContents(q: string, playlistId?: string, sourceIds?: string[], revision = 0) {
  return readSession(() =>
    jellyfinBrowseCache.searchPlaylist(JSON.stringify([q, playlistId, sourceIds, revision]), () =>
      invoke<PlaylistSearchHits>('search_jellyfin_playlist_contents', { q, playlistId, sourceIds })
    )
  )
}

export function listJellyfinPlaylists(
  query: PlaylistPageQuery & { q: string; sourceIds?: string[]; revision?: number },
  refresh = false
): Promise<LiveOffsetPage<JellyfinPlaylistSummary, string>> {
  return readSession(() =>
    jellyfinBrowseCache.playlistPage(
      query,
      async () => {
        const page = await invoke<PlaylistPage<Omit<JellyfinPlaylistSummary, 'kind'>> & { warning?: string }>(
          'list_jellyfin_playlists',
          {
            query: refresh ? { refresh: true } : {},
          }
        )
        return { items: page.items.map((item) => ({ ...item, kind: 'jellyfin' })), warning: page.warning }
      },
      () => searchJellyfinPlaylistContents(query.q, undefined, query.sourceIds, query.revision)
    )
  )
}
export const JELLYFIN_PLAYLIST_PAGE_SIZE = 32

export function getJellyfinPlaylistFirstPage(id: string) {
  const limit = JELLYFIN_PLAYLIST_PAGE_SIZE
  return readSession(() =>
    jellyfinBrowseCache.playlistWindow(id, 0, limit, () =>
      invoke<JellyfinPlaylistRead>('get_jellyfin_playlist_page', { id, offset: 0, limit })
    )
  )
}

export async function getJellyfinPlaylistRows(
  id: string,
  offset: number,
  order: JellyfinPlaylistEntry[]
): Promise<JellyfinPlaylistSlice> {
  const entries = order.slice(offset, offset + JELLYFIN_PLAYLIST_PAGE_SIZE)
  const trackIds = [...new Set(entries.flatMap((entry) => (entry.state === 'playable' ? [entry.trackId] : [])))]
  const tracks = await getPlaylistMetadata(id, trackIds)
  return { kind: 'page', total: order.length, entries, tracks }
}

export const getPlaylistMetadata = (id: string, trackIds: string[]) =>
  readSession(() =>
    trackIds.length
      ? jellyfinBrowseCache.playlistTracks(id, trackIds, () =>
          invoke<Record<string, JellyfinItem>>('get_jellyfin_playlist_tracks', { id, trackIds })
        )
      : Promise.resolve<Record<string, JellyfinItem>>({})
  )
export const getJellyfinPlaylist = (id: string) =>
  readSession(() =>
    jellyfinBrowseCache.playlistDetail(id, () => invoke<JellyfinPlaylistDetail>('get_jellyfin_playlist', { id }))
  )
export const getJellyfinPlaylistEditAccess = (id: string) =>
  readSession(() => invoke<boolean>('get_jellyfin_playlist_edit_access', { id }))
export async function editJellyfinPlaylist(id: string, revision: string, edit: JellyfinPlaylistEdit): Promise<void> {
  try {
    await readSession(() => invoke<void>('edit_jellyfin_playlist', { id, revision, edit }))
  } finally {
    // A rename can reach the server even if its acknowledgement never reaches the page.
    if (edit.kind === 'rename') jellyfinBrowseCache.clearPlaylists()
    else jellyfinBrowseCache.clearPlaylistRows(id)
  }
}
export const copyJellyfinPlaylist = (id: string, revision: string, name: string) =>
  readSession(() => invoke<PlaylistSummary>('copy_jellyfin_playlist', { id, revision, name }))
export const jellyfinBrowseCache = new JellyfinBrowseCache(jellyfinQuery, jellyfinCollection)

export const jellyfinHealth = new JellyfinConnectionHealth(async () => {
  await readSession(async () => {
    try {
      const status = await invoke<JellyfinStatus>('jellyfin_status', { probe: true })
      if (!status.connected) throw disconnected()
    } catch (error) {
      // A media request can observe an expired token before the webview does.
      if (jellyfinFailureCode(error) === 'disconnected') throw { code: 'expired' }
      throw error
    }
  })
})

export async function jellyfinStatus(): Promise<JellyfinStatus> {
  const status = await readSession(() => invoke<JellyfinStatus>('jellyfin_status'))
  jellyfinHealth.configure(status.connected)
  if (!status.connected) jellyfinBrowseCache.clear()
  return status
}

async function changeSession<Result>(change: () => Promise<Result>): Promise<Result> {
  const started: ConnectionChange = { state: 'changing', revision: connection.revision + 1 }
  connection = started
  publishSessionEvent('changing')
  try {
    return await change()
  } finally {
    if (connection.revision === started.revision) {
      connection = { state: 'idle', revision: started.revision }
      publishSessionEvent('settled')
    }
  }
}

export const jellyfinDisconnect = () => changeSession(() => invoke<void>('jellyfin_disconnect'))
export const jellyfinSetSharing = (generation: number, target: 'phone' | 'web', enabled: boolean) =>
  readSession(() => invoke<JellyfinStatus>('jellyfin_set_sharing', { generation, target, enabled }))
export const jellyfinConnect = (connection: {
  server: string
  username: string
  password: string
  allowHttp: boolean
  mobile: boolean
}) => changeSession(() => invoke<JellyfinStatus>('jellyfin_connect', connection))
