import { $ } from '@builder.io/qwik'

import type { StorageNode, Store, StoreActions } from '~/App'
import { loadTrackSelection, resolvePlaybackTracks } from '~/services/library-client'
import { FOLDERS_SEARCH_KEY } from '~/services/library-search'

export function useStoragePlayNode(store: Store, storeActions: StoreActions) {
  return $(async (node: StorageNode) => {
    const q = store.searchTerms[FOLDERS_SEARCH_KEY] ?? ''
    store.bootstrap.libraryError = ''
    try {
      await storeActions.playSelection(
        $(async (signal: AbortSignal) => ({
          songs: node.songId
            ? await resolvePlaybackTracks([node.songId])
            : await loadTrackSelection(
                {
                  direction: 'asc',
                  pathPrefix: node.relativePath || undefined,
                  q,
                  rootId: node.rootId,
                  sort: 'default',
                },
                { signal }
              ),
          index: 0,
          source: { kind: 'folder', label: node.name },
        }))
      )
    } catch {
      store.bootstrap.libraryError = 'Jukebox could not play that folder selection.'
    }
  })
}
