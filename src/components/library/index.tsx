import { $, component$, useComputed$, useContext, useSignal, useStore, useVisibleTask$ } from '@builder.io/qwik'
import { invoke } from '@tauri-apps/api/core'
import type { Song, Store } from '~/App'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { SongRow } from '~/components/library/SongRow'
import { SourceBrowseFeedback } from '~/components/library/SourceBrowseFeedback'
import { SourceBrowseHeading } from '~/components/library/SourceBrowseHeading'
import { SongTable, SONG_ROW_HEIGHT, BROWSE_SONG_COLUMNS, SongColumnLabels } from '~/components/library/SongTable'
import { ArrowDown } from '~/components/svg/ArrowDown'
import { ArrowUp } from '~/components/svg/ArrowUp'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { localCatalogPlayback } from '~/services/catalog-continuation'
import { librarySongAt } from '~/services/library-client'
import { updateFavoriteRating } from '~/services/library-db'
import { bindColumnResize } from './column-resize'
import { COLUMN_STORAGE_KEY, MAX_COLUMN_WIDTH, SONG_COLUMNS, columnLayout, columnPreferences } from './columns'
import { LOCAL_SOURCE } from '~/services/music-sources'

export const LocalSongs = component$<{ preview: boolean }>((view) => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const preferences = useStore(columnPreferences())
  const root = useSignal<HTMLElement>()
  const preferenceError = useSignal('')
  const columns = useComputed$(() => {
    const headings = SONG_COLUMNS.filter((column) => preferences[column.id].visible)
    return { headings, ids: headings.map((column) => column.id) }
  })
  const save = $(() => {
    try {
      localStorage.setItem(COLUMN_STORAGE_KEY, JSON.stringify(preferences))
      preferenceError.value = ''
    } catch {
      preferenceError.value = 'Column changes apply now, but could not be saved on this device.'
    }
  })

  useVisibleTask$(({ cleanup }) => {
    try {
      Object.assign(preferences, columnPreferences(JSON.parse(localStorage.getItem(COLUMN_STORAGE_KEY) || 'null')))
    } catch {
      preferenceError.value = 'Saved columns could not be loaded. Default columns are shown.'
    }
    if (!root.value) return
    cleanup(
      bindColumnResize(root.value, (id, width) => {
        preferences[id].width = width
        void save()
      })
    )
  })

  const playTrack = $(async (song: Song, index: number) => {
    void invoke('record_playback_client_event', { event: 'activation_requested' }).catch(() => undefined)
    try {
      store.libraryView.cursorIdx = index
      const catalog = localCatalogPlayback(store.libraryCatalog, index)
      const playback =
        catalog?.songs[catalog.index]?.id === song.id
          ? catalog
          : { songs: [song], index: 0, source: { kind: 'library', label: 'Library' } as const }
      await storeActions.playSelection($(() => playback))
    } catch {
      void invoke('record_playback_client_event', { event: 'activation_failed' }).catch(() => undefined)
      // Playback state exposes the generic, path-free failure to the player UI.
    }
  })

  const rateTrack = $(async (song: Song, rating: Song['favorRating']) => {
    try {
      await updateFavoriteRating(song.id, rating)
      song.favorRating = rating
      store.libraryCatalog.refreshKey += 1
      store.bootstrap.libraryError = ''
    } catch {
      store.bootstrap.libraryError = 'Jukebox could not update that favorite rating.'
    }
  })

  const count = useComputed$(() =>
    view.preview ? Math.min(6, store.libraryCatalog.total) : store.libraryCatalog.total
  )

  return (
    <section
      class={['songs-library', view.preview && 'source-browse-preview']}
      ref={root}
      style={columnLayout(preferences)}
      aria-label={LOCAL_SOURCE.label}
    >
      {view.preview ? (
        <SourceBrowseHeading source={LOCAL_SOURCE} hasMore={store.libraryCatalog.total > count.value} />
      ) : (
        <PageToolbar title="Songs">
          <details class="songs-column-menu">
            <summary>Columns</summary>
            <div class="songs-column-options">
              {SONG_COLUMNS.map((column) => (
                <label key={column.id}>
                  <input
                    type="checkbox"
                    checked={preferences[column.id].visible}
                    disabled={column.id === 'title'}
                    onChange$={(_, element) => {
                      preferences[column.id].visible = element.checked
                      if (!element.checked && store.sorting.startsWith(`${column.id}-`)) store.sorting = 'default'
                      void save()
                    }}
                  />
                  {column.label}
                </label>
              ))}
              <button
                type="button"
                onClick$={() => {
                  Object.assign(preferences, columnPreferences())
                  if (!SONG_COLUMNS.some((column) => column.visible && store.sorting.startsWith(`${column.id}-`)))
                    store.sorting = 'default'
                  void save()
                }}
              >
                Reset columns
              </button>
            </div>
          </details>
        </PageToolbar>
      )}
      {preferenceError.value && (
        <p role="status" class="songs-preference-error">
          {preferenceError.value}
        </p>
      )}
      {view.preview && (
        <SourceBrowseFeedback
          noun="songs"
          search={store.catalogSearch}
          status={store.libraryCatalog.status}
          total={store.libraryCatalog.total}
          error={store.libraryCatalog.error}
          onRetry$={storeActions.reloadLibrary}
        />
      )}
      {(!view.preview || count.value > 0) && (
        <SongTable
          label={`Music library · ${LOCAL_SOURCE.label}`}
          count={count.value}
          preview={view.preview}
          onRangeChange={storeActions.requestLibraryRange}
          scrollToRow={store.libraryView.cursorIdx}
          renderItem={component$(({ index, style }) => {
            const song = librarySongAt(store.libraryCatalog, index)
            if (!song) return <div class="songs-grid" style={{ ...style, height: `${SONG_ROW_HEIGHT}px` }} />
            return (
              <SongRow
                key={song.id}
                index={index}
                song={song}
                style={style}
                columns={view.preview ? BROWSE_SONG_COLUMNS : columns.value.ids}
                selected={!view.preview && store.libraryView.cursorIdx === index}
                playing={store.playback.current?.id === song.id}
                onPlay$={$(() => playTrack(song, index))}
                onQueue$={$(() => storeActions.enqueueSong(song))}
                onRate$={$((rating) => rateTrack(song, rating))}
              />
            )
          })}
          renderHeader={component$(() =>
            view.preview ? (
              <SongColumnLabels columns={BROWSE_SONG_COLUMNS} />
            ) : (
              columns.value.headings.map((column) => (
                <div
                  key={column.id}
                  class="songs-column-heading"
                  role="columnheader"
                  aria-sort={
                    store.sorting === `${column.id}-asc`
                      ? 'ascending'
                      : store.sorting === `${column.id}-desc`
                        ? 'descending'
                        : 'none'
                  }
                >
                  {column.id === 'duration' ? (
                    <span class="songs-column-label">{column.label}</span>
                  ) : (
                    <button
                      type="button"
                      class="songs-column-label"
                      onClick$={() => {
                        const ascending = `${column.id}-asc` as Store['sorting']
                        store.sorting =
                          store.sorting === ascending ? (`${column.id}-desc` as Store['sorting']) : ascending
                      }}
                    >
                      <span>{column.label}</span>
                      {store.sorting === `${column.id}-desc` && <ArrowDown />}
                      {store.sorting === `${column.id}-asc` && <ArrowUp />}
                    </button>
                  )}
                  <span
                    role="separator"
                    tabIndex={0}
                    aria-orientation="vertical"
                    aria-label={`Resize ${column.label} column`}
                    aria-valuemin={column.min}
                    aria-valuemax={MAX_COLUMN_WIDTH}
                    aria-valuenow={preferences[column.id].width}
                    data-column-resize={column.id}
                    class="songs-column-resize"
                    title="Drag to resize. Arrow keys adjust width. Double-click to reset."
                  />
                </div>
              ))
            )
          )}
        />
      )}
      {!view.preview && store.libraryCatalog.total === 0 && store.libraryCatalog.status === 'ready' && (
        <p class="songs-empty">
          {store.catalogSearch ? 'No songs match your search.' : 'Import music to start your library.'}
        </p>
      )}
    </section>
  )
})
