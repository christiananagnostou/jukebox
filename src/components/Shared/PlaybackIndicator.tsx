import { component$, useContext } from '@builder.io/qwik'

import { StoreContext } from '~/routes/layout'

export const PlaybackIndicator = component$(() => {
  const store = useContext(StoreContext)
  const paused = store.playback.isPaused
  return (
    <svg
      class="playback-indicator"
      viewBox="0 0 20 20"
      width="16"
      height="16"
      role="img"
      aria-label={paused ? 'Current track, paused' : 'Now playing'}
      data-paused={paused}
    >
      <path fill="currentColor" d="M2 8h3l5-4v12l-5-4H2z" />
      <g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
        <path d="M13 7a5 5 0 0 1 0 6" />
        <path class="playback-ripple" d="M15.5 4.5a8.5 8.5 0 0 1 0 11" />
      </g>
    </svg>
  )
})
