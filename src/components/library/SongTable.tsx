import { component$, type Component, type QRL } from '@builder.io/qwik'

import type { ListItemStyle } from '~/App'
import VirtualList from '~/components/Shared/VirtualList'

export const SONG_ROW_HEIGHT = 30

interface SongTableProps {
  label: string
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
        <VirtualList
          numItems={props.count}
          itemHeight={SONG_ROW_HEIGHT}
          onRangeChange={props.onRangeChange}
          initialScrollTop={props.initialScrollTop}
          onScrollPositionChange={props.onScrollPositionChange}
          scrollToRow={props.scrollToRow}
          renderItem={props.renderItem}
        />
      </div>
    </div>
  </div>
))
