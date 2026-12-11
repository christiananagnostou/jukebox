import { component$, useComputed$, useContext, useSignal } from '@builder.io/qwik'

import { DetailsIcon, QueueIcon } from '~/components/svg/PlaybackModeIcons'
import { StoreContext } from '~/routes/layout'
import { playbackSong } from '~/services/playback-view'

import Player from './player'
import Queue from './queue'
import TrackDetails from './track-details'

export default component$(() => {
  const store = useContext(StoreContext)
  const current = useComputed$(() => playbackSong(store.playback.current))
  const inspect = useSignal(false)
  const showDetails = !!current.value && inspect.value
  return (
    <aside class="app-audio-sidebar" aria-label="Music player">
      <Player />
      <div class="playback-views" role="group" aria-label="Player view">
        <button
          type="button"
          class="playback-interactive"
          aria-pressed={!showDetails}
          onClick$={() => (inspect.value = false)}
        >
          <QueueIcon /> Up next
        </button>
        <button
          type="button"
          class="playback-interactive"
          aria-pressed={showDetails}
          disabled={!current.value}
          onClick$={() => (inspect.value = true)}
        >
          <DetailsIcon /> Track details
        </button>
      </div>
      <div class="playback-pane" hidden={showDetails}>
        <Queue />
      </div>
      {showDetails && current.value && <TrackDetails key={current.value.id} song={current.value} />}
    </aside>
  )
})
