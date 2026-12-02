import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { Song } from '~/App'
import { JellyfinBrowseCache } from '~/jellyfin/browse'
import type {
  JellyfinItem,
  JellyfinLibrary,
  JellyfinStatus,
  JellyfinCatalogStatus,
  JellyfinQuery,
  JellyfinPage,
  JellyfinPlaylistDetail,
  JellyfinPlaylistSummary,
} from '~/jellyfin/model'
import type { LiveOffsetPage } from './library-client'
import type { JellyfinDestination } from './library-destination'
import type { PlaylistPage, PlaylistPageQuery, PlaylistSummary } from './playlist-client'
export * from '~/jellyfin/model'

type SessionEvent = 'changing' | 'settled' | 'expired'
type ConnectionChange = { state: 'idle' | 'changing'; revision: number }
let connection: ConnectionChange = { state: 'idle', revision: 0 }
const sessionListeners = new Set<(event: SessionEvent) => void>()

function publishSessionEvent(event: SessionEvent): void {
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
export const jellyfinFavoriteRating = (id: string) =>
  readSession(() => invoke<Song['favorRating']>('get_jellyfin_favorite_rating', { id }))
export const setJellyfinFavoriteRating = (id: string, rating: Song['favorRating']) =>
  readSession(() => invoke<void>('update_jellyfin_favorite_rating', { id, rating }))
export const jellyfinQuery = (query: JellyfinQuery) =>
  readSession(() => invoke<JellyfinPage>('jellyfin_query', { query }))
export const jellyfinCollection = ({ id, kind }: JellyfinDestination) =>
  readSession(() => invoke<JellyfinItem>('jellyfin_collection', { id, kind }))
export async function listJellyfinPlaylists(
  query: PlaylistPageQuery & { q: string }
): Promise<LiveOffsetPage<JellyfinPlaylistSummary>> {
  const page = await readSession(() =>
    invoke<PlaylistPage<Omit<JellyfinPlaylistSummary, 'kind'>>>('list_jellyfin_playlists', { query })
  )
  return {
    kind: 'live',
    items: page.items.map((item) => ({ ...item, kind: 'jellyfin' })),
    itemIds: page.items.map(({ id }) => id),
    total: page.total,
  }
}
export const getJellyfinPlaylist = (id: string) =>
  readSession(() => invoke<JellyfinPlaylistDetail>('get_jellyfin_playlist', { id }))
export const copyJellyfinPlaylist = (id: string, revision: string, name: string) =>
  readSession(() => invoke<PlaylistSummary>('copy_jellyfin_playlist', { id, revision, name }))
export const jellyfinBrowseCache = new JellyfinBrowseCache(jellyfinQuery, jellyfinCollection)

export async function jellyfinStatus(): Promise<JellyfinStatus> {
  const status = await invoke<JellyfinStatus>('jellyfin_status')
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
export const jellyfinConnect = (connection: {
  server: string
  username: string
  password: string
  allowHttp: boolean
  mobile: boolean
}) => changeSession(() => invoke<JellyfinStatus>('jellyfin_connect', connection))
