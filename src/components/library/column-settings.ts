import { createContextId, useContextProvider, useStore, useVisibleTask$, type Signal } from '@builder.io/qwik'

import {
  COLUMN_STORAGE_KEY,
  columnPreferences,
  columnWidth,
  type ColumnPreferences,
  type SongColumn,
  type SongColumnId,
} from './columns'

export interface ColumnSettings {
  preferences: ColumnPreferences
  loaded: boolean
  error: string
}

export const ColumnSettingsContext = createContextId<ColumnSettings>('song-column-settings')
export const VisibleSongColumns = createContextId<Readonly<Signal<readonly SongColumn[]>>>('visible-song-columns')

export type ColumnChange =
  | { kind: 'visibility'; id: SongColumnId; visible: boolean }
  | { kind: 'width'; id: SongColumnId; width: number }
  | { kind: 'reset' }

export function restoreColumnSettings(state: ColumnSettings) {
  if (state.loaded) return
  state.loaded = true
  try {
    state.preferences = columnPreferences(JSON.parse(localStorage.getItem(COLUMN_STORAGE_KEY) || 'null'))
  } catch {
    state.error = 'Saved columns could not be read. Default columns are shown.'
  }
}

export function changeColumns(state: ColumnSettings, change: ColumnChange) {
  restoreColumnSettings(state)
  if (change.kind === 'reset') state.preferences = columnPreferences()
  else if (change.kind === 'width') state.preferences[change.id].width = columnWidth(change.id, change.width)
  else state.preferences[change.id].visible = change.id === 'title' || change.visible
  try {
    localStorage.setItem(COLUMN_STORAGE_KEY, JSON.stringify(state.preferences))
    state.error = ''
  } catch {
    state.error = 'Column changes apply now but could not be saved on this device.'
  }
}

export function useSongColumnSettings() {
  const state = useStore<ColumnSettings>({ preferences: columnPreferences(), loaded: false, error: '' })
  useContextProvider(ColumnSettingsContext, state)
  useVisibleTask$(() => restoreColumnSettings(state), { strategy: 'document-ready' })
}
