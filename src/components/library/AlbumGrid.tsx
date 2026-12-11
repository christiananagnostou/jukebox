import { $, component$, Slot, useSignal, useStore, useVisibleTask$, type Component, type QRL } from '@builder.io/qwik'

import VirtualList from '~/components/Shared/VirtualList'

export const ALBUM_GRID_GAP = 16
const MIN_CARD_WIDTH = 180
// Card height is its width plus the title, artist and metadata block.
const CARD_DETAILS_HEIGHT = 84

export function albumGridColumns(available: number): number {
  return Math.max(1, Math.floor((available + ALBUM_GRID_GAP) / (MIN_CARD_WIDTH + ALBUM_GRID_GAP)))
}

export type AlbumGridItemProps = { index: number; priority: boolean }

interface AlbumGridProps {
  count: number
  renderItem: Component<AlbumGridItemProps>
  initialScrollTop?: number
  onScrollPositionChange?: QRL<(top: number) => void>
  onRangeChange?: QRL<(start: number, end: number) => void>
}

export const AlbumGrid = component$<AlbumGridProps>((props) => {
  const viewport = useSignal<HTMLDivElement>()
  const grid = useStore({ columns: 1, rowHeight: MIN_CARD_WIDTH + CARD_DETAILS_HEIGHT })

  useVisibleTask$(({ track, cleanup }) => {
    const element = track(() => viewport.value)
    if (!element) return
    const measure = () => {
      const available = element.clientWidth - ALBUM_GRID_GAP
      if (available <= 0) return
      grid.columns = albumGridColumns(available - ALBUM_GRID_GAP)
      grid.rowHeight = available / grid.columns + CARD_DETAILS_HEIGHT
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    cleanup(() => observer.disconnect())
  })

  return (
    <div class="album-grid" style={{ '--album-grid-gap': `${ALBUM_GRID_GAP}px` }}>
      <VirtualList
        viewportRef={viewport}
        numItems={Math.ceil(props.count / grid.columns)}
        itemHeight={grid.rowHeight}
        overscan={2}
        initialScrollTop={props.initialScrollTop}
        onScrollPositionChange={props.onScrollPositionChange}
        onRangeChange={$((start, end) =>
          props.onRangeChange?.(start * grid.columns, Math.min(props.count - 1, (end + 1) * grid.columns - 1))
        )}
        renderItem={component$(({ index: row, style }) => {
          const start = row * grid.columns
          const count = Math.max(0, Math.min(grid.columns, props.count - start))
          return (
            <div class="album-grid-row" style={{ ...style, '--album-grid-columns': grid.columns }}>
              {Array.from({ length: count }, (_, offset) => {
                const index = start + offset
                return props.renderItem({ index, priority: row === 0 }, String(index), 0)
              })}
            </div>
          )
        })}
      >
        <Slot />
      </VirtualList>
    </div>
  )
})
