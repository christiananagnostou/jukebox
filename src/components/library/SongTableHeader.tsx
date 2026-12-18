import { component$, useContext } from '@builder.io/qwik'

import { ArrowDown } from '~/components/svg/ArrowDown'
import { ArrowUp } from '~/components/svg/ArrowUp'
import { useControlPopover } from '~/hooks/useControlPopover'
import { StoreContext } from '~/routes/layout'

import { changeColumns, ColumnSettingsContext, VisibleSongColumns } from './column-settings'
import { isSortable, MAX_COLUMN_WIDTH, type SongColumn } from './columns'

export const SongTableHeader = component$<{ available: readonly SongColumn[]; sortable?: boolean }>((props) => {
  const store = useContext(StoreContext)
  const settings = useContext(ColumnSettingsContext)
  const visible = useContext(VisibleSongColumns)
  const { id: editorId, trigger, panel: editor } = useControlPopover('right')

  return (
    <div class="songs-grid songs-header" role="row" aria-rowindex={1}>
      {visible.value.map((column) => {
        const asc = store.sorting === `${column.id}-asc`
        const desc = store.sorting === `${column.id}-desc`
        const sortable = props.sortable && isSortable(column.id)
        return (
          <div
            role="columnheader"
            key={column.id}
            class="songs-column-heading"
            data-heading={column.id}
            aria-label={column.label}
            aria-sort={sortable && (asc || desc) ? (asc ? 'ascending' : 'descending') : undefined}
          >
            {sortable ? (
              <button
                type="button"
                class="songs-column-label"
                onClick$={() => {
                  if (isSortable(column.id)) store.sorting = `${column.id}-${asc ? 'desc' : 'asc'}`
                }}
              >
                <span>{column.label}</span>
                {asc && <ArrowUp />}
                {desc && <ArrowDown />}
              </button>
            ) : (
              <span class="songs-column-label">{column.label}</span>
            )}
            <span
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label={`Resize ${column.label} column`}
              aria-valuemin={column.min}
              aria-valuemax={MAX_COLUMN_WIDTH}
              aria-valuenow={settings.preferences[column.id].width}
              data-column-resize={column.id}
              class="songs-column-resize"
              title="Drag to resize. Arrow keys adjust width. Double-click to reset."
            />
          </div>
        )
      })}
      <div class="songs-column-tools" role="presentation">
        <button
          type="button"
          ref={trigger}
          popovertarget={editorId}
          class="songs-edit-columns"
          aria-label="Edit columns"
          title="Edit columns"
          aria-haspopup="dialog"
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m11.9 4.7 3.4 3.4M4 16l3.8-.9L16 6.9a1.7 1.7 0 0 0 0-2.4l-.5-.5a1.7 1.7 0 0 0-2.4 0l-8.2 8.2L4 16Z" />
          </svg>
        </button>
        <div
          id={editorId}
          popover="auto"
          role="dialog"
          aria-label="Track columns"
          ref={editor}
          class="songs-column-options"
        >
          {props.available.map((column) => (
            <label key={column.id}>
              <input
                class="app-checkbox"
                type="checkbox"
                checked={settings.preferences[column.id].visible}
                disabled={column.id === 'title'}
                onChange$={(_, input) =>
                  changeColumns(settings, { kind: 'visibility', id: column.id, visible: input.checked })
                }
              />
              {column.label}
            </label>
          ))}
          <button type="button" onClick$={() => changeColumns(settings, { kind: 'reset' })}>
            Reset columns
          </button>
          {settings.error && <p role="status">{settings.error}</p>}
        </div>
      </div>
    </div>
  )
})
