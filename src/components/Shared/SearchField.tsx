import { $, component$, useContext, useOnWindow, useSignal, type QRL } from '@builder.io/qwik'

import { SearchGlyph } from '~/components/svg/SearchGlyph'
import { StoreContext } from '~/routes/layout'
import { LIBRARY_SEARCH_MAX_LENGTH } from '~/services/library-search'
import { shouldFocusLibrarySearch } from '~/services/search-shortcut'

export const SearchField = component$<{
  value: string
  placeholder: string
  label: string
  clearLabel: string
  pending?: boolean
  secondary?: boolean
  onChange$: QRL<(text: string, commit?: boolean) => void>
}>((props) => {
  const store = useContext(StoreContext)
  const searchInput = useSignal<HTMLInputElement>()
  useOnWindow(
    'keydown',
    $((e: Event) => {
      if (props.secondary && document.querySelector('input[data-primary-search]')) return
      if (!e.defaultPrevented && !store.showKeyShortcuts && shouldFocusLibrarySearch(e as KeyboardEvent)) {
        e.preventDefault()
        searchInput.value?.focus()
      }
    })
  )

  return (
    <div class="library-search-field">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <g>
          <SearchGlyph />
        </g>
        <circle class="search-spinner" cx="12" cy="12" r="8" stroke-dasharray="35 16" />
      </svg>
      <input
        ref={searchInput}
        type="search"
        name="Search"
        data-primary-search={props.secondary ? undefined : ''}
        placeholder={props.placeholder}
        value={props.value}
        maxLength={LIBRARY_SEARCH_MAX_LENGTH}
        autoComplete="off"
        autoCorrect="off"
        aria-autocomplete="none"
        aria-label={props.label}
        aria-busy={Boolean(props.pending)}
        onInput$={(event, input) => {
          const edit = event as InputEvent
          const complete =
            !edit.isComposing &&
            (edit.inputType === 'insertFromPaste' ||
              edit.inputType === 'insertReplacementText' ||
              (edit.data?.length ?? 0) > 1)
          return props.onChange$(input.value, complete)
        }}
        onKeyDown$={(event, input) => {
          if (event.isComposing) return
          if (event.key === 'Escape' || event.key === 'Enter') {
            event.preventDefault()
            event.stopPropagation()
            void props.onChange$(event.key === 'Escape' ? '' : input.value, true)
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
      ) : !props.secondary ? (
        <kbd aria-label="Press slash to search">/</kbd>
      ) : null}
    </div>
  )
})
