import { $, useComputed$, useContext } from '@builder.io/qwik'
import { useLocation } from '@builder.io/qwik-city'

import { StoreContext } from '~/routes/layout'
import { LIBRARY_SEARCH_MAX_LENGTH, librarySearchScope } from '~/services/library-search'

export function useLibrarySearch() {
  const store = useContext(StoreContext)
  const location = useLocation()
  const scope = useComputed$(() => librarySearchScope(location.url))
  const term = useComputed$(() => (scope.value ? (store.searchTerms[scope.value.key] ?? '') : ''))
  const setTerm = $((input: string) => {
    const key = scope.value?.key
    if (!key) return
    const value = input.slice(0, LIBRARY_SEARCH_MAX_LENGTH)
    if (value) store.searchTerms[key] = value
    else delete store.searchTerms[key]
    if (key === 'local') {
      store.libraryView.cursorIdx = 0
      store.artistView.artistIdx = 0
      store.artistView.albumIdx = 0
      store.artistView.trackIdx = 0
    }
  })
  return { scope, setTerm, term }
}
