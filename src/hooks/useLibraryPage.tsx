import type { Store, StoreActions } from '~/App'
import { $ } from '@builder.io/qwik'
import { localCatalogPlayback } from '~/services/catalog-continuation'
import { lastLoadedLibraryIndex } from '~/services/library-client'

export const LibraryStore = {
  libraryView: {
    cursorIdx: 0,
  },
}

export function useLibraryPage(store: Store, storeActions: StoreActions) {
  const playHighlighted = $(() => {
    const playback = localCatalogPlayback(store.libraryCatalog, store.libraryView.cursorIdx)
    if (playback) return storeActions.playSelection($(() => playback))
  })

  const highlightUp = $(async () => {
    if (!store.libraryCatalog.total) return
    store.libraryView.cursorIdx =
      store.libraryView.cursorIdx <= 0 ? lastLoadedLibraryIndex(store.libraryCatalog) : store.libraryView.cursorIdx - 1
    await storeActions.requestLibraryRange(store.libraryView.cursorIdx, store.libraryView.cursorIdx)
  })

  const highlightDown = $(async () => {
    if (!store.libraryCatalog.total) return
    store.libraryView.cursorIdx =
      store.libraryView.cursorIdx >= store.libraryCatalog.total - 1 ? 0 : store.libraryView.cursorIdx + 1
    await storeActions.requestLibraryRange(store.libraryView.cursorIdx, store.libraryView.cursorIdx)
  })

  return {
    playHighlighted,
    highlightUp,
    highlightDown,
  }
}
