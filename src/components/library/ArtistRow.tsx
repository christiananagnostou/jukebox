import { component$ } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import type { MusicSource } from '~/services/music-sources'

import { MusicSourceIcon } from './MusicSourceIcon'

export const ARTIST_ROW_HEIGHT = 30

interface ArtistRowProps {
  label: string
  count?: number
  style?: ListItemStyle
  selected?: boolean
  source?: MusicSource['kind']
  href: string
}

export const ArtistRow = component$<ArtistRowProps>((props) => (
  <Link
    class="library-browse-row"
    style={{ ...props.style, height: `${ARTIST_ROW_HEIGHT}px` }}
    data-selected={props.selected ? 'true' : undefined}
    href={props.href}
    aria-label={`Open artist ${props.label}`}
    data-catalog-item={props.href}
  >
    {props.source && <MusicSourceIcon kind={props.source} />}
    <span class="min-w-0 flex-1 truncate">{props.label}</span>
    {props.count !== undefined && <span class="library-browse-count">{props.count}</span>}
  </Link>
))
