import { $, component$, useComputed$, useContext, useOnWindow, useSignal, useTask$ } from '@builder.io/qwik'
import { useLibrarySearch } from '~/hooks/useLibrarySearch'
import { StoreContext } from '~/routes/layout'
import { LIBRARY_SEARCH_MAX_LENGTH } from '~/services/library-search'
import { isEditableTarget, shouldFocusLibrarySearch } from '~/services/search-shortcut'

export default component$(() => {
  const store = useContext(StoreContext)
  const { scope, setTerm, term } = useLibrarySearch()
  const searchInput = useSignal<HTMLInputElement>()
  useTask$(({ track }) => {
    if (!track(() => scope.value)) store.isTyping = false
  })

  useOnWindow(
    'keydown',
    $((e: Event) => {
      if (
        scope.value &&
        !e.defaultPrevented &&
        !isEditableTarget(e.target) &&
        shouldFocusLibrarySearch(e as KeyboardEvent, store.isTyping)
      ) {
        e.preventDefault()
        searchInput.value?.focus()
      }
    })
  )

  const footerStatus = useComputed$(() => {
    if (scope.value?.key.startsWith('jellyfin')) {
      return store.searchSummary?.key === scope.value.key ? store.searchSummary.text : ''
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
      `${store.libraryCatalog.total} songs`
    )
  })

  return (
    <footer class="library-search-footer" data-searchable={scope.value ? 'true' : 'false'}>
      {scope.value && (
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
            onBlur$={() => (store.isTyping = false)}
            onFocus$={() => (store.isTyping = true)}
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
