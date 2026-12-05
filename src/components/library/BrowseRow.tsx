import { component$ } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import type { MusicSource } from '~/services/music-sources'

import { MusicSourceIcon } from './MusicSourceIcon'

export const BROWSE_ROW_HEIGHT = 30

interface BrowseRowProps {
  label: string
  ariaLabel?: string
  count?: number
  style?: ListItemStyle
  selected?: boolean
  cursor?: boolean
  source?: MusicSource['kind']
  href?: string
}

export const BrowseRow = component$<BrowseRowProps>((props) => {
  const row = {
    class: 'library-browse-row',
    style: { ...props.style, height: `${BROWSE_ROW_HEIGHT}px` },
    'data-selected': props.selected ? 'true' : undefined,
    'data-cursor': props.cursor ? 'true' : undefined,
  }
  const label = (
    <>
      {props.source && <MusicSourceIcon kind={props.source} />}
      <span class="min-w-0 flex-1 truncate">{props.label}</span>
      {props.count !== undefined && <span class="library-browse-count">{props.count}</span>}
    </>
  )
  return props.href ? (
    <Link {...row} href={props.href} aria-label={props.ariaLabel} data-catalog-item={props.href}>
      {label}
    </Link>
  ) : (
    <div {...row}>{label}</div>
  )
})
