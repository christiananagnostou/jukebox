import {
  $,
  component$,
  noSerialize,
  Slot,
  useComputed$,
  useContext,
  useContextProvider,
  useSignal,
  useVisibleTask$,
  type Component,
  type NoSerialize,
  type QRL,
} from '@builder.io/qwik'

import type { ListItemStyle } from '~/App'
import VirtualList from '~/components/Shared/VirtualList'

import { bindColumnResize } from './column-resize'
import { changeColumns, ColumnSettingsContext, VisibleSongColumns } from './column-settings'
import { availableColumns, columnLayout, type CollectionColumn } from './columns'
import { SongTableHeader } from './SongTableHeader'
import { TrackMenu } from './track-menu'

export const SONG_ROW_HEIGHT = 30
export const SONG_HEADER_HEIGHT = 36

interface SongTableProps {
  label: string
  count: number
  sortable?: boolean
  collectionColumn?: CollectionColumn
  renderItem: Component<{ index: number; style: ListItemStyle }>
  onRangeChange?: QRL<(start: number, end: number) => void>
  initialScrollTop?: number
  onScrollPositionChange?: QRL<(top: number) => void>
  scrollToRow?: number
}

interface TrackMenuSession {
  row: HTMLElement
  id?: string
  index: string | null
  enqueue: QRL<() => void>
}

function stillQueueable(session?: TrackMenuSession): session is TrackMenuSession {
  return (
    !!session &&
    session.row.isConnected &&
    session.row.hasAttribute('data-queueable') &&
    session.row.dataset.catalogItem === session.id &&
    session.row.getAttribute('aria-rowindex') === session.index
  )
}

export const SongTable = component$<SongTableProps>((props) => {
  const settings = useContext(ColumnSettingsContext)
  const available = useComputed$(() => availableColumns(props.collectionColumn))
  const visible = useComputed$(() => available.value.filter(({ id }) => settings.preferences[id].visible))
  const layout = useComputed$(() => columnLayout(settings.preferences, visible.value))
  useContextProvider(VisibleSongColumns, visible)
  const viewport = useSignal<HTMLElement>()
  const menu = useSignal<HTMLElement>()
  const session = useSignal<NoSerialize<TrackMenuSession>>()
  const open = $((row: HTMLElement, x: number, y: number, enqueue: QRL<() => void>) => {
    const panel = menu.value
    if (!panel || !row.isConnected) return
    session.value = noSerialize({ row, id: row.dataset.catalogItem, index: row.getAttribute('aria-rowindex'), enqueue })
    panel.showPopover()
    const { offsetWidth, offsetHeight } = panel
    panel.style.left = Math.max(0, Math.min(x, window.innerWidth - offsetWidth)) + 'px'
    panel.style.top = Math.max(0, Math.min(y, window.innerHeight - offsetHeight)) + 'px'
    panel.querySelector('button')?.focus({ preventScroll: true })
  })
  useContextProvider(TrackMenu, open)
  useVisibleTask$(
    ({ cleanup }) => {
      const root = viewport.value
      const panel = menu.value
      if (!root || !panel) return
      cleanup(bindColumnResize(root, (id, width) => changeColumns(settings, { kind: 'width', id, width })))
      const close = () => {
        if (session.value) panel.hidePopover()
      }
      const outside = (event: PointerEvent) => {
        if (!panel.contains(event.target as Node)) close()
      }
      const toggle = (event: ToggleEvent) => {
        if (event.newState === 'open') root.ownerDocument.addEventListener('pointerdown', outside, true)
        else {
          root.ownerDocument.removeEventListener('pointerdown', outside, true)
          session.value = undefined
        }
      }
      const key = (event: KeyboardEvent) => {
        if ((event.target as Element).closest('.songs-header')) {
          if (event.key !== '/' || (event.target as Element).closest('[popover]')) event.stopPropagation()
          return
        }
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
      panel.addEventListener('beforetoggle', toggle)
      cleanup(() => {
        root.removeEventListener('keydown', key)
        root.removeEventListener('scroll', close, true)
        panel.removeEventListener('beforetoggle', toggle)
        root.ownerDocument.removeEventListener('pointerdown', outside, true)
      })
    },
    { strategy: 'document-ready' }
  )
  return (
    <div class="songs-table" ref={viewport} style={layout.value}>
      <VirtualList
        table={{ headerHeight: SONG_HEADER_HEIGHT, label: props.label, columns: visible.value.length }}
        numItems={props.count}
        itemHeight={SONG_ROW_HEIGHT}
        onRangeChange={props.onRangeChange}
        initialScrollTop={props.initialScrollTop}
        onScrollPositionChange={props.onScrollPositionChange}
        scrollToRow={props.scrollToRow}
        renderItem={props.renderItem}
      >
        <SongTableHeader q:slot="header" available={available.value} sortable={props.sortable} />
        <Slot />
      </VirtualList>
      <div
        ref={menu}
        // WebKit dismisses an auto popover on the pointerup of the opening right-click.
        popover="manual"
        role="menu"
        aria-label="Track actions"
        class="track-context-menu"
        onKeyDown$={(event) => {
          if (event.key === 'Escape' || event.key === 'Tab') {
            const active = session.value
            menu.value?.hidePopover()
            if (stillQueueable(active))
              active.row.querySelector<HTMLButtonElement>('.songs-title')?.focus({ preventScroll: true })
          }
        }}
      >
        <button
          type="button"
          role="menuitem"
          onClick$={async () => {
            const active = session.value
            menu.value?.hidePopover()
            if (stillQueueable(active)) await active.enqueue()
          }}
        >
          Add to queue
        </button>
      </div>
    </div>
  )
})
