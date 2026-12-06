import { component$, type Signal } from '@builder.io/qwik'

import { SearchField } from '~/components/Shared/SearchField'

export default component$((props: { search: Signal<string>; count?: number }) => (
  <footer class="library-search-footer">
    <SearchField
      value={props.search.value}
      label="Search tracks in this playlist"
      placeholder="Find tracks"
      clearLabel="Clear track search"
      onChange$={(text) => {
        props.search.value = text
      }}
    />
    {props.count !== undefined && (
      <span class="library-search-status" aria-live="polite">
        {props.count}{' '}
        {props.search.value.trim()
          ? props.count === 1
            ? 'match'
            : 'matches'
          : props.count === 1
            ? 'entry'
            : 'entries'}
      </span>
    )}
  </footer>
))
