import { $, useSignal } from '@builder.io/qwik'
import type { StorageNode, Store, StoreActions } from '~/App'
import { loadTrackSelection, resolvePlaybackTracks } from '~/services/library-client'

export function useStoragePlayNode(store: Store, storeActions: StoreActions) {
  const generation = useSignal(0)
  return $(async (node: StorageNode) => {
    const request = ++generation.value
    try {
      const songs = node.songId
        ? await resolvePlaybackTracks([node.songId])
        : await loadTrackSelection({
            direction: 'asc',
            pathPrefix: node.relativePath || undefined,
            q: store.searchTerms.local ?? '',
            rootId: node.rootId,
            sort: 'default',
          })
      if (request !== generation.value || !songs.length) return
      store.bootstrap.libraryError = ''
      await storeActions.playTracks(songs, 0, { kind: 'folder', label: node.name })
    } catch {
      if (request === generation.value) store.bootstrap.libraryError = 'Jukebox could not play that folder selection.'
    }
  })
}
