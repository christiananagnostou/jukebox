import { invoke } from '@tauri-apps/api/core'
import type { JellyfinItem, JellyfinLibrary, JellyfinStatus, JellyfinQuery, JellyfinPage } from '~/jellyfin/model'
import type { JellyfinDestination } from './library-destination'
export * from '~/jellyfin/model'

export const jellyfinStatus = () => invoke<JellyfinStatus>('jellyfin_status')
export const jellyfinLibraries = () => invoke<JellyfinLibrary[]>('jellyfin_libraries')
export const jellyfinQuery = (query: JellyfinQuery) => invoke<JellyfinPage>('jellyfin_query', { query })
export const jellyfinCollection = ({ id, kind }: JellyfinDestination) =>
  invoke<JellyfinItem>('jellyfin_collection', { id, kind })
export const jellyfinDisconnect = () => invoke<void>('jellyfin_disconnect')
export const jellyfinConnect = (connection: {
  server: string
  username: string
  password: string
  allowHttp: boolean
  mobile: boolean
}) => invoke<JellyfinStatus>('jellyfin_connect', connection)
