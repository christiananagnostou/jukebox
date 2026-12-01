import { component$, Slot, type QRL } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'

export const BROWSE_ROW_HEIGHT = 30

interface BrowseRowProps {
  label: string
  ariaLabel?: string
  count?: number
  style?: ListItemStyle
  selected?: boolean
  cursor?: boolean
  href?: string
  onClick$?: QRL<() => void>
  onDblClick$?: QRL<() => void>
}

export const BrowseRow = component$<BrowseRowProps>((props) => {
  const style = { ...props.style, height: `${BROWSE_ROW_HEIGHT}px` }
  if (props.href) {
    return (
      <Link class="library-browse-row" href={props.href} aria-label={props.ariaLabel} style={style}>
        <span class="truncate">{props.label}</span>
        {props.count !== undefined && <span class="library-browse-count">{props.count}</span>}
      </Link>
    )
  }
  return (
    <button
      type="button"
      class="library-browse-row"
      aria-label={props.ariaLabel}
      data-selected={props.selected ? 'true' : undefined}
      data-cursor={props.cursor ? 'true' : undefined}
      style={style}
      onClick$={props.onClick$}
      onDblClick$={props.onDblClick$}
    >
      <span class="truncate">{props.label}</span>
      {props.count !== undefined && <span class="library-browse-count">{props.count}</span>}
      <Slot />
    </button>
  )
})
