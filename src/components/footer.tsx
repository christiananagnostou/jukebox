import { $, component$, useComputed$, useContext, useOnWindow, useSignal } from '@builder.io/qwik'
import { useLocation } from '@builder.io/qwik-city'
import { useLibrarySearch } from '~/hooks/useLibrarySearch'
import { StoreContext } from '~/routes/layout'
import { LIBRARY_SEARCH_MAX_LENGTH } from '~/services/library-search'
import { resolveMusicScope, scopeIncludesLocal } from '~/services/music-sources'
import { shouldFocusLibrarySearch } from '~/services/search-shortcut'

export default component$(() => {
  const store = useContext(StoreContext)
  const { scope, setTerm, term } = useLibrarySearch()
  const searchInput = useSignal<HTMLInputElement>()
  const location = useLocation()
  const canSearch = useComputed$(
    () =>
      Boolean(scope.value) &&
      (location.url.pathname.replace(/\/$/, '') !== '/storage' ||
        (store.musicSources.preference.state === 'ready' && scopeIncludesLocal(store.musicSources)))
  )

  useOnWindow(
    'keydown',
    $((e: Event) => {
      if (
        canSearch.value &&
        !e.defaultPrevented &&
        !store.showKeyShortcuts &&
        shouldFocusLibrarySearch(e as KeyboardEvent)
      ) {
        e.preventDefault()
        searchInput.value?.focus()
      }
    })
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
      (/^\/songs\/?$/.test(location.url.pathname) &&
      resolveMusicScope(store.musicSources).sources.length === 1 &&
      scopeIncludesLocal(store.musicSources)
        ? `${store.libraryCatalog.total} songs`
        : '')
    )
  })

  return (
    <footer class="library-search-footer" data-searchable={canSearch.value ? 'true' : 'false'}>
      {scope.value && canSearch.value && (
        <div class="library-search-field">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" />
            <path d="m16 16 4 4" />
          </svg>
          <input
            ref={searchInput}
            type="search"
            name="Search"
            id="search-input"
            placeholder={scope.value.placeholder}
            value={term.value}
            maxLength={LIBRARY_SEARCH_MAX_LENGTH}
            autoComplete="off"
            autoCorrect="off"
            aria-autocomplete="none"
            aria-label="Search your music library"
            onInput$={(_, input) => setTerm(input.value)}
            onKeyDown$={(event, input) => {
              if (event.key === 'Escape' || event.key === 'Enter') {
                event.preventDefault()
                event.stopPropagation()
                if (event.key === 'Escape') void setTerm('')
                input.blur()
              }
            }}
          />
          {term.value ? (
            <button
              type="button"
              onClick$={() => {
                void setTerm('')
                searchInput.value?.focus()
              }}
              aria-label="Clear library search"
              title="Clear search"
            >
              ×
            </button>
          ) : (
            <kbd aria-label="Press slash to search">/</kbd>
          )}
        </div>
      )}
      <span class="library-search-status" aria-live="polite">
        {footerStatus.value}
      </span>
    </footer>
  )
})
