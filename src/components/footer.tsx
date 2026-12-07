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
      location.url.pathname.replace(/\/$/, '') !== '/storage' ||
      (store.musicSources.preference.state === 'ready' && scopeIncludesLocal(store.musicSources))
  )

  if (!scope.value || !canSearch.value || location.url.pathname.replace(/\/$/, '') === '/playlists') return null
  return (
    <footer class="library-search-footer">
      <SearchField
        value={term.value}
        placeholder={scope.value.placeholder}
        label="Search your music library"
        clearLabel="Clear library search"
        pending={Object.values(store.pendingSearches).includes(location.url.pathname)}
        onChange$={setTerm}
      />
    </footer>
  )
})
