import { component$, type QRL } from '@builder.io/qwik'

import { Play } from '~/components/svg/Play'

export default component$(
  (props: { name: string; artist: string; busy?: boolean; onPlay$: QRL<() => void | Promise<void>> }) => (
    <button
      type="button"
      class="album-card-play"
      onClick$={props.onPlay$}
      disabled={props.busy}
      aria-busy={props.busy}
      aria-label={`Play ${props.name} by ${props.artist || 'Unknown artist'}`}
      title={`Play ${props.name}`}
    >
      <Play />
    </button>
  )
)
