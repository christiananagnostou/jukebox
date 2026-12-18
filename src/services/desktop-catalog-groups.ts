import { convertFileSrc } from '@tauri-apps/api/core'

import { invoke } from '~/services/native-command'

import type { GroupAlbum, GroupPage, GroupView, GroupWindow } from './catalog-groups'

export function albumCover(album: GroupAlbum) {
  if (!album.cover) return
  return album.copies[0]?.sourceId === 'local' && !album.cover.startsWith('http')
    ? convertFileSrc(album.cover)
    : album.cover
}

interface SearchWindow {
  key: string
  page?: GroupPage
  pending?: Promise<GroupPage>
}

// Retain just the first search window per view. Native rechecks both access and the
// SQLite revision on every revisit before the webview can reuse those rows.
const searches = new Map<GroupView, SearchWindow>()

export function queryGroupedCatalog(query: GroupWindow, version?: string): Promise<GroupPage> {
  if (version === undefined || !query.q || query.offset !== 0 || query.collection) {
    return invoke('query_grouped_catalog', { query })
  }
  const key = JSON.stringify([version, query])
  const previous = searches.get(query.view)
  const window: SearchWindow = previous?.key === key ? previous : { key }
  if (window.pending) return window.pending
  searches.set(query.view, window)
  const page = window.page
  const read = page
    ? invoke<GroupPage | null>('query_grouped_catalog', { query, knownRevision: page.revision }).then(
        (result) => result ?? page
      )
    : invoke<GroupPage>('query_grouped_catalog', { query })
  window.pending = read
    .then((result) => {
      window.page = result.sourceUnavailable || result.indexing ? undefined : result
      return result
    })
    .finally(() => {
      window.pending = undefined
    })
  return window.pending
}
