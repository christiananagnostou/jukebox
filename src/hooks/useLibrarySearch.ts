import { $, useComputed$, useContext, useId, useSignal, useTask$, useVisibleTask$, type Signal } from '@builder.io/qwik'
import { useLocation } from '@builder.io/qwik-city'

import type { Store } from '~/App'
import { StoreContext } from '~/routes/layout'
import {
  CATALOG_SEARCH_KEY,
  LIBRARY_SEARCH_DELAY_MS,
  LIBRARY_SEARCH_MAX_LENGTH,
  librarySearchScope,
  normalizeCatalogSearch,
} from '~/services/library-search'

export function useLibrarySearch() {
  const store = useContext(StoreContext)
  const location = useLocation()
  const scope = useComputed$(() => librarySearchScope(location.url))
  const term = useComputed$(() => (scope.value ? (store.searchTerms[scope.value.key] ?? '') : ''))
  const setTerm = $((input: string, commit = false) => {
    const key = scope.value?.key
    if (!key) return
    const value = input.slice(0, LIBRARY_SEARCH_MAX_LENGTH)
    if (value) store.searchTerms[key] = value
    else delete store.searchTerms[key]
    if (key === CATALOG_SEARCH_KEY && (!value || commit)) {
      store.catalogSearch = normalizeCatalogSearch(value)
    }
  })
  return { scope, setTerm, term }
}

export function useCommittedCatalogSearch(store: Store) {
  const location = useLocation()
  useTask$(({ track, cleanup }) => {
    const term = track(() => normalizeCatalogSearch(store.searchTerms[CATALOG_SEARCH_KEY] ?? ''))
    if (term === store.catalogSearch) return
    const delay = /^\/(songs|albums|artists|storage)\/?$/.test(location.url.pathname) ? 60 : LIBRARY_SEARCH_DELAY_MS
    const timer = setTimeout(() => (store.catalogSearch = term), delay)
    cleanup(() => clearTimeout(timer))
  })
}

export function useDebouncedSearch(input: Signal<string>) {
  const query = useSignal('')
  useTask$(({ track, cleanup }) => {
    const text = track(() => normalizeCatalogSearch(input.value))
    if (!text) query.value = ''
    else if (text !== query.value) {
      const timer = setTimeout(() => (query.value = text), LIBRARY_SEARCH_DELAY_MS)
      cleanup(() => clearTimeout(timer))
    }
  })
  return query
}

// The footer is a sibling of the page. Each mounted reader owns only its own pending state.
export function useSearchActivity(pending: Signal<boolean>) {
  const store = useContext(StoreContext)
  const location = useLocation()
  const owner = useId()
  useVisibleTask$(
    ({ track, cleanup }) => {
      const path = track(() => location.url.pathname)
      if (!track(() => pending.value)) return
      store.pendingSearches = { ...store.pendingSearches, [owner]: path }
      cleanup(() => {
        const remaining = { ...store.pendingSearches }
        delete remaining[owner]
        store.pendingSearches = remaining
      })
    },
    { strategy: 'document-ready' }
  )
}
