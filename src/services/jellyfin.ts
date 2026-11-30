import { invoke } from '@tauri-apps/api/core'
import type { JellyfinLibrary, JellyfinStatus, JellyfinQuery, JellyfinPage } from '~/jellyfin/model'
export * from '~/jellyfin/model'

export const jellyfinStatus = () => invoke<JellyfinStatus>('jellyfin_status')
export const jellyfinLibraries = () => invoke<JellyfinLibrary[]>('jellyfin_libraries')
export const jellyfinQuery = (query: JellyfinQuery) => invoke<JellyfinPage>('jellyfin_query', { query })
export const jellyfinArtworkUrls = (ids: string[]) => invoke<string[]>('jellyfin_artwork_urls', { ids })
export const jellyfinDisconnect = () => invoke<void>('jellyfin_disconnect')
export const jellyfinConnect = (connection: {
  server: string
  username: string
  password: string
  allowHttp: boolean
  mobile: boolean
}) => invoke<JellyfinStatus>('jellyfin_connect', connection)
