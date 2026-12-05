import { component$, type QRL } from '@builder.io/qwik'

import { ArrowDown } from '~/components/svg/ArrowDown'
import { ArrowUp } from '~/components/svg/ArrowUp'
import type { PlaylistMoveDirection } from '~/services/playlist-client'

export default component$(
  (props: {
    title: string
    playlist: string
    disabled: boolean
    canMoveUp: boolean
    canMoveDown: boolean
    onMove$: QRL<(direction: PlaylistMoveDirection) => void>
    onRemove$: QRL<() => void>
  }) => (
    <span class="playlist-entry-actions">
      {(['up', 'down'] as const).map((direction) => (
        <button
          key={direction}
          type="button"
          disabled={props.disabled || !(direction === 'up' ? props.canMoveUp : props.canMoveDown)}
          aria-label={`Move ${props.title} ${direction}`}
          title={`Move ${direction}`}
          onClick$={() => props.onMove$(direction)}
        >
          {direction === 'up' ? <ArrowUp /> : <ArrowDown />}
        </button>
      ))}
      <button
        type="button"
        disabled={props.disabled}
        onClick$={props.onRemove$}
        title="Remove entry"
        aria-label={`Remove ${props.title} from ${props.playlist}`}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          width="12"
          height="12"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
        >
          <path d="m4 4 8 8m0-8-8 8" />
        </svg>
      </button>
    </span>
  )
)
