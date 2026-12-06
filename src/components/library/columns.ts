export const SONG_COLUMNS = [
  { id: 'title', label: 'Title', width: 260, min: 140, visible: true },
  { id: 'artist', label: 'Artist', width: 180, min: 100, visible: true },
  { id: 'album', label: 'Album', width: 220, min: 100, visible: true },
  { id: 'duration', label: 'Duration', width: 88, min: 80, visible: true },
  { id: 'source', label: 'Source', width: 64, min: 52, visible: false },
  { id: 'track', label: 'Track', width: 80, min: 64, visible: false },
  { id: 'hertz', label: 'Sample rate', width: 120, min: 100, visible: false },
  { id: 'date', label: 'Year', width: 80, min: 64, visible: false },
  { id: 'date-added', label: 'Date added', width: 120, min: 100, visible: false },
  { id: 'fave', label: 'Favorites', width: 88, min: 80, visible: true },
  { id: 'history', label: 'Play history', width: 210, min: 110, visible: true },
  { id: 'manage', label: 'Manage', width: 108, min: 98, visible: true },
] as const

export type SongColumn = (typeof SONG_COLUMNS)[number]
export type SongColumnId = SongColumn['id']
export type CollectionColumn = 'history' | 'manage'

export function availableColumns(collection?: CollectionColumn) {
  return SONG_COLUMNS.filter(({ id }) => (id !== 'history' && id !== 'manage') || id === collection)
}

export function isSortable(id: SongColumnId) {
  return id !== 'duration' && id !== 'source' && id !== 'history' && id !== 'manage'
}
export type ColumnPreferences = Record<SongColumnId, { width: number; visible: boolean }>
export const COLUMN_STORAGE_KEY = 'jukebox.song-columns.v1'
export const MAX_COLUMN_WIDTH = 800

export function columnWidth(id: SongColumnId, width: number): number {
  const column = SONG_COLUMNS.find((column) => column.id === id)!
  return Number.isFinite(width) ? Math.min(MAX_COLUMN_WIDTH, Math.max(column.min, Math.round(width))) : column.width
}

export function columnPreferences(value?: unknown): ColumnPreferences {
  const saved = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return Object.fromEntries(
    SONG_COLUMNS.map((column) => {
      const item = saved[column.id] as { width?: unknown; visible?: unknown } | undefined
      return [
        column.id,
        {
          width: columnWidth(column.id, typeof item?.width === 'number' ? item.width : column.width),
          visible: column.id === 'title' || (typeof item?.visible === 'boolean' ? item.visible : column.visible),
        },
      ]
    })
  ) as ColumnPreferences
}

export function columnLayout(preferences: ColumnPreferences, visible: readonly SongColumn[]): Record<string, string> {
  const widths = visible.map(({ id }) => `var(--song-${id}-width)`)
  return {
    ...Object.fromEntries(visible.map(({ id }) => [`--song-${id}-width`, `${preferences[id].width}px`])),
    '--song-grid': [...widths, 'minmax(0, 1fr)', 'var(--song-tools-width)'].join(' '),
    '--song-min-width': `calc(${widths.join(' + ')} + var(--song-tools-width))`,
  }
}

export function songDuration(value: string): string {
  return value.replace(/\.\d+$/, '').replace(/^0:(?=\d+:)/, '') || '-'
}
