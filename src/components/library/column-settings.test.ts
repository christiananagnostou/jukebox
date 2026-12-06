import { afterEach, describe, expect, it, vi } from 'vitest'

import { changeColumns, restoreColumnSettings, type ColumnSettings } from './column-settings'
import { availableColumns, COLUMN_STORAGE_KEY, columnLayout, columnPreferences, SONG_COLUMNS } from './columns'

const initial = (): ColumnSettings => ({ preferences: columnPreferences(), error: '', loaded: false })
afterEach(() => vi.unstubAllGlobals())

describe('shared track columns', () => {
  it('merges the first edit with the existing v1 layout even if restoration has not run yet', () => {
    const getItem = vi.fn(() => JSON.stringify({ source: { visible: true, width: 75 }, artist: { visible: false } }))
    const setItem = vi.fn()
    vi.stubGlobal('localStorage', { getItem, setItem })
    const state = initial()
    changeColumns(state, { kind: 'width', id: 'title', width: 432 })
    restoreColumnSettings(state)
    expect(getItem).toHaveBeenCalledExactlyOnceWith(COLUMN_STORAGE_KEY)
    const stored = JSON.parse(setItem.mock.calls[0][1])
    expect(stored.title.width).toBe(432)
    expect(stored.source).toEqual({ visible: true, width: 75 })
    expect(stored.artist.visible).toBe(false)
    expect(stored.history.visible).toBe(true)
    expect(stored.manage.visible).toBe(true)
  })

  it('retains unsaved edits in memory through a storage failure and persists them on the next successful edit', () => {
    const setItem = vi.fn().mockImplementationOnce(() => {
      throw new Error('Full')
    })
    vi.stubGlobal('localStorage', { getItem: () => '{broken', setItem })
    const state = initial()
    restoreColumnSettings(state)
    expect(state.error).toContain('could not be read')
    changeColumns(state, { kind: 'visibility', id: 'artist', visible: false })
    expect(state.error).toContain('could not be saved')
    expect(state.preferences.artist.visible).toBe(false)
    changeColumns(state, { kind: 'visibility', id: 'title', visible: false })
    expect(state.error).toBe('')
    expect(state.preferences.title.visible).toBe(true)
    expect(JSON.parse(setItem.mock.calls[1][1]).artist.visible).toBe(false)
    changeColumns(state, { kind: 'reset' })
    expect(state.preferences).toEqual(columnPreferences())
  })

  it('allocates the same ordered widths to the grid and scrollable area for every visibility mask and collection capability', () => {
    for (let mask = 0; mask < 2 ** (SONG_COLUMNS.length - 1); mask++) {
      const saved = Object.fromEntries(
        SONG_COLUMNS.map(({ id }, index) => [id, { visible: Boolean(mask & (1 << (index - 1))), width: mask - 250 }])
      )
      const prefs = columnPreferences(saved)
      for (const extra of [undefined, 'history', 'manage'] as const) {
        const displayed = availableColumns(extra).filter(({ id }) => prefs[id].visible)
        const layout = columnLayout(prefs, displayed)
        const gridWidths = layout['--song-grid'].match(/var\(--song-[a-z-]+-width\)/g)
        const minWidths = layout['--song-min-width'].match(/var\(--song-[a-z-]+-width\)/g)
        expect(gridWidths).toEqual(minWidths)
        expect(gridWidths?.length).toBe(displayed.length + 1)
        expect(displayed[0].id).toBe('title')
      }
    }
  })
})
