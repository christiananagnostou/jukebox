import { component$, Slot, type QRL } from '@builder.io/qwik'

import type { ListItemStyle } from '~/App'

export const BROWSE_ROW_HEIGHT = 30

interface BrowseRowProps {
  label: string
  ariaLabel?: string
  count?: number
  style: ListItemStyle
  selected?: boolean
  cursor?: boolean
  onClick$: QRL<() => void>
  onDblClick$?: QRL<() => void>
}

export const BrowseRow = component$<BrowseRowProps>((props) => (
  <button
    type="button"
    class="library-browse-row"
    aria-label={props.ariaLabel}
    data-selected={props.selected ? 'true' : undefined}
    data-cursor={props.cursor ? 'true' : undefined}
    style={{ ...props.style, height: `${BROWSE_ROW_HEIGHT}px` }}
    onClick$={props.onClick$}
    onDblClick$={props.onDblClick$}
  >
    <span class="truncate">{props.label}</span>
    {props.count !== undefined && <span class="library-browse-count">{props.count}</span>}
    <Slot />
  </button>
))
