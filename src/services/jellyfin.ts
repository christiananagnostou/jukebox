import { invoke } from '@tauri-apps/api/core'
import type { Song } from '~/App'
import { JellyfinBrowseCache } from '~/jellyfin/browse'
import type { JellyfinItem, JellyfinLibrary, JellyfinStatus, JellyfinQuery, JellyfinPage } from '~/jellyfin/model'
import type { JellyfinDestination } from './library-destination'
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
