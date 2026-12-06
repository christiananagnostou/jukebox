import { component$, type QRL } from '@builder.io/qwik'

import { Play } from '~/components/svg/Play'

export type ArtistView = 'albums' | 'tracks'

export const ArtistViewToggle = component$<{ view: ArtistView; onView$: QRL<(view: ArtistView) => void> }>((props) => (
  <div class="artist-view-toggle" role="group" aria-label="Artist view">
    <button type="button" aria-pressed={props.view === 'albums'} onClick$={() => props.onView$('albums')}>
      Albums
    </button>
    <button type="button" aria-pressed={props.view === 'tracks'} onClick$={() => props.onView$('tracks')}>
      Tracks
    </button>
  </div>
))

export const CollectionPlay = component$<{
  label: string
  disabled?: boolean
  onPrepare$?: QRL<() => void>
  onPlay$: QRL<() => void>
}>((props) => (
  <button
    type="button"
    class="collection-play page-utility-button"
    disabled={props.disabled}
    onPointerEnter$={props.onPrepare$}
    onFocus$={props.onPrepare$}
    onClick$={props.onPlay$}
  >
    <span aria-hidden="true">
      <Play />
    </span>
    {props.label}
  </button>
))
