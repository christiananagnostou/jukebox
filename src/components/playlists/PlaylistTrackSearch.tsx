import { component$, type Signal } from '@builder.io/qwik'

import { SearchField } from '~/components/Shared/SearchField'

export default component$((props: { search: Signal<string> }) => (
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
  </footer>
))
