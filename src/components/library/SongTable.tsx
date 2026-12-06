import {
  $,
  component$,
  useContextProvider,
  useSignal,
  useVisibleTask$,
  type Component,
  type QRL,
} from '@builder.io/qwik'

import type { ListItemStyle } from '~/App'
import VirtualList from '~/components/Shared/VirtualList'

import { SONG_COLUMNS } from './columns'
import type { SongColumnId } from './columns'
import { TrackMenu } from './track-menu'

export const SONG_ROW_HEIGHT = 30
export const BROWSE_SONG_COLUMNS = ['title', 'artist', 'album', 'duration'] as const

export const SongColumnLabels = component$<{ columns: readonly SongColumnId[] }>(({ columns }) =>
  columns.map((column) => (
    <span key={column} role="columnheader" class="songs-column-label">
      {SONG_COLUMNS.find((candidate) => candidate.id === column)?.label}
    </span>
  ))
)

interface SongTableProps {
  label: string
  count: number
  renderHeader?: Component
  extraHeading?: string
  renderItem: Component<{ index: number; style: ListItemStyle }>
  onRangeChange?: QRL<(start: number, end: number) => void>
  initialScrollTop?: number
  onScrollPositionChange?: QRL<(top: number) => void>
  scrollToRow?: number
  sourceGutter?: boolean
}

export const SongTable = component$<SongTableProps>((props) => {
  const viewport = useSignal<HTMLElement>()
  const menu = useSignal<HTMLElement>()
  const queue = useSignal<QRL<() => void>>()
  const targetId = useSignal('')
  const target = useSignal<HTMLElement>()
  const open = $((row: HTMLElement, x: number, y: number, action: QRL<() => void>) => {
    const panel = menu.value
    if (!panel || !row.isConnected) return
    targetId.value = row.dataset.catalogItem ?? ''
    target.value = row
    queue.value = action
    panel.showPopover()
    panel.style.left = Math.max(0, Math.min(x, window.innerWidth - panel.offsetWidth)) + 'px'
    panel.style.top = Math.max(0, Math.min(y, window.innerHeight - panel.offsetHeight)) + 'px'
    panel.querySelector('button')?.focus({ preventScroll: true })
  })
  useContextProvider(TrackMenu, open)
  useVisibleTask$(({ cleanup }) => {
    const root = viewport.value
    if (!root) return
    const close = () => menu.value?.hidePopover()
    const outside = (event: PointerEvent) => {
      if (menu.value?.matches(':popover-open') && !menu.value.contains(event.target as Node)) close()
    }
    root.ownerDocument.addEventListener('pointerdown', outside, true)
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
      const row = (event.target as HTMLElement).closest<HTMLElement>('[data-queueable]')
      if (!row) return
      event.preventDefault()
      const rect = (event.target as HTMLElement).getBoundingClientRect()
      row.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom })
      )
    }
    root.addEventListener('keydown', key)
    root.addEventListener('scroll', close, true)
    cleanup(() => {
      root.ownerDocument.removeEventListener('pointerdown', outside, true)
      root.removeEventListener('keydown', key)
      root.removeEventListener('scroll', close, true)
    })
  })
  return (
    <div class="songs-horizontal-scroll" ref={viewport} data-extra-column={props.extraHeading ? 'true' : undefined}>
      <div class="songs-table" role="table" aria-label={props.label} aria-rowcount={props.count + 1}>
        <div class="songs-grid songs-header" role="row" aria-rowindex={1} stoppropagation:keydown>
          <span role="columnheader" aria-label="Playback" />
          {props.sourceGutter !== false && <span role="columnheader" aria-label="Source" title="Source" />}
          {props.renderHeader ? (
            props.renderHeader({}, 'headings', 0)
          ) : (
            <SongColumnLabels columns={BROWSE_SONG_COLUMNS} />
          )}
          {props.extraHeading && (
            <span class="songs-column-label" role="columnheader">
              {props.extraHeading}
            </span>
          )}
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
      <div
        ref={menu}
        popover="manual"
        role="menu"
        aria-label="Track actions"
        class="track-context-menu"
        onKeyDown$={(event) => {
          if (event.key === 'Escape' || event.key === 'Tab') {
            menu.value?.hidePopover()
            target.value?.querySelector<HTMLButtonElement>('.songs-title')?.focus({ preventScroll: true })
          }
        }}
      >
        <button
          type="button"
          role="menuitem"
          onClick$={async () => {
            menu.value?.hidePopover()
            if (target.value?.isConnected && target.value.dataset.catalogItem === targetId.value) await queue.value?.()
          }}
        >
          Add to queue
        </button>
      </div>
    </div>
  )
})
