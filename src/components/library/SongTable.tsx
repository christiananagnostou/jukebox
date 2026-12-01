import { component$, type Component, type QRL } from '@builder.io/qwik'

import type { ListItemStyle } from '~/App'
import VirtualList from '~/components/Shared/VirtualList'
import { SONG_COLUMNS } from './columns'
import type { SongRowColumn } from './SongRow'

export const SONG_ROW_HEIGHT = 30
export const BROWSE_SONG_COLUMNS = ['title', 'artist', 'album', 'duration', 'queue'] as const

export const SongColumnLabels = component$<{ columns: readonly SongRowColumn[] }>(({ columns }) =>
  columns.map((column) =>
    column === 'queue' ? (
      <span key={column} role="columnheader" aria-label="Queue" />
    ) : (
      <span key={column} role="columnheader" class="songs-column-label">
        {SONG_COLUMNS.find((candidate) => candidate.id === column)?.label}
      </span>
    )
  )
)

interface SongTableProps {
  label: string
  preview?: boolean
  count: number
  renderHeader: Component
  renderItem: Component<{ index: number; style: ListItemStyle }>
  onRangeChange?: QRL<(start: number, end: number) => void>
  initialScrollTop?: number
  onScrollPositionChange?: QRL<(top: number) => void>
  scrollToRow?: number
}

export const SongTable = component$<SongTableProps>((props) => (
  <div class="songs-horizontal-scroll">
    <div class="songs-table" role="table" aria-label={props.label} aria-rowcount={props.count + 1}>
      <div class="songs-grid songs-header" role="row" aria-rowindex={1} stoppropagation:keydown>
        <span role="columnheader" aria-label="Playback" />
        {props.renderHeader({}, 'headings', 0)}
      </div>
      <div class="min-h-0 flex-1" role="rowgroup">
        {props.preview ? (
          Array.from({ length: props.count }, (_, index) =>
            props.renderItem({ index, style: { position: 'relative', top: '0', width: '100%' } }, String(index), 0)
          )
        ) : (
          <VirtualList
            numItems={props.count}
            itemHeight={SONG_ROW_HEIGHT}
            onRangeChange={props.onRangeChange}
            initialScrollTop={props.initialScrollTop}
            onScrollPositionChange={props.onScrollPositionChange}
            scrollToRow={props.scrollToRow}
            renderItem={props.renderItem}
          />
        )}
      </div>
    </div>
  </div>
))
