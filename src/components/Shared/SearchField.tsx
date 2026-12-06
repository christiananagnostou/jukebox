import { $, component$, useContext, useOnWindow, useSignal, type QRL } from '@builder.io/qwik'

import { StoreContext } from '~/routes/layout'
import { LIBRARY_SEARCH_MAX_LENGTH } from '~/services/library-search'
import { shouldFocusLibrarySearch } from '~/services/search-shortcut'

export const SearchField = component$<{
  value: string
  placeholder: string
  label: string
  clearLabel: string
  onChange$: QRL<(text: string) => void>
}>((props) => {
  const store = useContext(StoreContext)
  const searchInput = useSignal<HTMLInputElement>()
  useOnWindow(
    'keydown',
    $((e: Event) => {
      if (!e.defaultPrevented && !store.showKeyShortcuts && shouldFocusLibrarySearch(e as KeyboardEvent)) {
        e.preventDefault()
        searchInput.value?.focus()
      }
    })
  )

  return (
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
        placeholder={props.placeholder}
        value={props.value}
        maxLength={LIBRARY_SEARCH_MAX_LENGTH}
        autoComplete="off"
        autoCorrect="off"
        aria-autocomplete="none"
        aria-label={props.label}
        onInput$={(_, input) => props.onChange$(input.value)}
        onKeyDown$={(event, input) => {
          if (event.key === 'Escape' || event.key === 'Enter') {
            event.preventDefault()
            event.stopPropagation()
            if (event.key === 'Escape') void props.onChange$('')
            input.blur()
          }
        }}
      />
      {props.value ? (
        <button
          type="button"
          onClick$={() => {
            void props.onChange$('')
            searchInput.value?.focus()
          }}
          aria-label={props.clearLabel}
          title="Clear search"
        >
          ×
        </button>
      ) : (
        <kbd aria-label="Press slash to search">/</kbd>
      )}
    </div>
  )
})
