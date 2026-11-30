import { invoke } from '@tauri-apps/api/core'
import { JellyfinBrowseCache } from '~/jellyfin/browse'
import type { JellyfinItem, JellyfinLibrary, JellyfinStatus, JellyfinQuery, JellyfinPage } from '~/jellyfin/model'
import type { JellyfinDestination } from './library-destination'
export * from '~/jellyfin/model'

export const jellyfinLibraries = () => invoke<JellyfinLibrary[]>('jellyfin_libraries')
export const jellyfinQuery = (query: JellyfinQuery) => invoke<JellyfinPage>('jellyfin_query', { query })
export const jellyfinCollection = ({ id, kind }: JellyfinDestination) =>
  invoke<JellyfinItem>('jellyfin_collection', { id, kind })
export const jellyfinBrowseCache = new JellyfinBrowseCache(jellyfinQuery, jellyfinCollection)

export async function jellyfinStatus(): Promise<JellyfinStatus> {
  const status = await invoke<JellyfinStatus>('jellyfin_status')
  if (!status.connected) jellyfinBrowseCache.clear()
  return status
}

async function changeSession<Result>(change: () => Promise<Result>): Promise<Result> {
  jellyfinBrowseCache.clear()
  try {
    return await change()
  } finally {
    jellyfinBrowseCache.clear()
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
