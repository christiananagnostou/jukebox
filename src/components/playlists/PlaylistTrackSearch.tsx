import { component$, useContext, type Signal } from '@builder.io/qwik'

import { SearchField } from '~/components/Shared/SearchField'
import { StoreContext } from '~/routes/layout'

export const FindLibraryTerm = component$((props: { search: Signal<string> }) => {
  const store = useContext(StoreContext)
  if (!store.catalogSearch || props.search.value) return null
  return (
    <button
      type="button"
      class="page-toolbar-button truncate"
      onClick$={() => {
        props.search.value = store.catalogSearch
      }}
    >
      Find “{store.catalogSearch}” in this playlist
    </button>
  )
})

export default component$((props: { search: Signal<string>; pending?: boolean }) => (
  <footer class="library-search-footer">
    <SearchField
      value={props.search.value}
      label="Search tracks in this playlist"
      placeholder="Find tracks"
      pending={props.pending}
      clearLabel="Clear track search"
      onChange$={(text) => {
        props.search.value = text
      }}
    />
  </footer>
))
