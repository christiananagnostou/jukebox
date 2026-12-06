import { component$, useComputed$, useContext } from '@builder.io/qwik'
import { useLocation } from '@builder.io/qwik-city'

import { useLibrarySearch } from '~/hooks/useLibrarySearch'
import { StoreContext } from '~/routes/layout'
import { scopeIncludesLocal } from '~/services/music-sources'

import { SearchField } from './Shared/SearchField'

export default component$(() => {
  const store = useContext(StoreContext)
  const { scope, setTerm, term } = useLibrarySearch()
  const location = useLocation()
  const canSearch = useComputed$(
    () =>
      Boolean(scope.value) &&
      (location.url.pathname.replace(/\/$/, '') !== '/storage' ||
        (store.musicSources.preference.state === 'ready' && scopeIncludesLocal(store.musicSources)))
  )

  const footerStatus = useComputed$(() => {
    if (scope.value?.key.startsWith('jellyfin:') || location.url.pathname.replace(/\/$/, '') === '/jellyfin') {
      return store.searchSummary && store.searchSummary.key === scope.value?.key ? store.searchSummary.text : ''
    }
    const progress = store.sync.total ? ` ${store.sync.processed}/${store.sync.total}` : ''
    const syncStatus =
      store.sync.status === 'idle'
        ? ''
        : store.sync.status === 'error'
          ? store.sync.message || 'Library operation failed'
          : `${store.sync.message || (store.sync.status === 'scanning' ? 'Scanning' : 'Importing')}${progress}`
    return (
      syncStatus ||
      store.bootstrap.libraryError ||
      store.bootstrap.settingsWarning ||
      (store.searchSummary && store.searchSummary.key === location.url.pathname.replace(/\/$/, '')
        ? store.searchSummary.text
        : '')
    )
  })

  if (location.url.pathname.replace(/\/$/, '') === '/playlists' && !footerStatus.value) return null
  return (
    <footer class="library-search-footer" data-searchable={canSearch.value ? 'true' : 'false'}>
      {scope.value && canSearch.value && (
        <SearchField
          value={term.value}
          placeholder={scope.value.placeholder}
          label="Search your music library"
          clearLabel="Clear library search"
          onChange$={setTerm}
        />
      )}
      <span class="library-search-status" aria-live="polite">
        {footerStatus.value}
      </span>
    </footer>
  )
})
