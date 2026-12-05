import { component$, type Signal } from '@builder.io/qwik'

import { LIBRARY_SEARCH_MAX_LENGTH } from '~/services/library-search'

import { PLAYLIST_FORM_CONTROL_CLASS } from './styles'

export default component$((props: { search: Signal<string>; count?: number }) => (
  <>
    <input
      type="search"
      class={`${PLAYLIST_FORM_CONTROL_CLASS} playlist-track-search`}
      aria-label="Search tracks in this playlist"
      placeholder="Find tracks"
      value={props.search.value}
      maxLength={LIBRARY_SEARCH_MAX_LENGTH}
      onInput$={(_, input) => {
        props.search.value = input.value
      }}
    />
    {props.count !== undefined && (
      <span class="whitespace-nowrap tabular-nums">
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
  </>
))
