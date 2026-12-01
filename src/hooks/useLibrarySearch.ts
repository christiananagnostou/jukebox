import { $, useComputed$, useContext, useTask$ } from '@builder.io/qwik'
import { useLocation } from '@builder.io/qwik-city'

import type { Store } from '~/App'
import { StoreContext } from '~/routes/layout'
import {
  CATALOG_SEARCH_KEY,
  LIBRARY_SEARCH_DELAY_MS,
  LIBRARY_SEARCH_MAX_LENGTH,
  librarySearchScope,
} from '~/services/library-search'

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
  })
  return { scope, setTerm, term }
}

export function useCommittedCatalogSearch(store: Store) {
  useTask$(({ track, cleanup }) => {
    const term = track(() => store.searchTerms[CATALOG_SEARCH_KEY]?.trim() ?? '')
    if (term === store.catalogSearch) return
    const timer = setTimeout(() => {
      store.libraryView.cursorIdx = 0
      store.catalogSearch = term
    }, LIBRARY_SEARCH_DELAY_MS)
    cleanup(() => clearTimeout(timer))
  })
}
