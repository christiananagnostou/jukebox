import { $, component$, useComputed$, useContext, useSignal, useStore, useVisibleTask$ } from '@builder.io/qwik'

import { convertFileSrc } from '@tauri-apps/api/core'

import type { Song, Store } from '~/App'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { ArrowDown } from '~/components/svg/ArrowDown'
import { ArrowUp } from '~/components/svg/ArrowUp'
import { useCatalogCursor } from '~/hooks/useCatalogCursor'
import { useGroupedCatalog } from '~/hooks/useGroupedCatalog'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { groupSong, type CatalogCopy, type GroupCollection, type GroupTrack } from '~/services/catalog-groups'
import { prepareGroupedPlayback } from '~/services/grouped-playback'
import { jellyfinError, parseJellyfinId } from '~/services/jellyfin'
import { AGGREGATE_PAGE_SIZE, aggregateItemAt } from '~/services/library-client'
import { updateFavoriteRating } from '~/services/library-db'
import { GroupedCatalogFeedback } from './GroupedCatalogFeedback'
import { GroupedCollectionHeader } from './GroupedCollectionHeader'
import type { ArtistView } from './CollectionControls'
import type { QRL } from '@builder.io/qwik'
import { LibraryScopeNotice } from './LibraryScopeNotice'
import { SongRow } from './SongRow'
import { SongTable, SONG_ROW_HEIGHT } from './SongTable'
import { bindColumnResize } from './column-resize'
import { COLUMN_STORAGE_KEY, MAX_COLUMN_WIDTH, SONG_COLUMNS, columnLayout, columnPreferences } from './columns'

const ALBUM_COLUMNS = ['track', 'title', 'album', 'duration', 'source'] as const

export const CatalogSongs = component$<{ collection?: GroupCollection; onView$?: QRL<(view: ArtistView) => void> }>(
  (props) => {
    const store = useContext(StoreContext)
    const actions = useContext(StoreActionsContext)
    const preferences = useStore(columnPreferences())
    const root = useSignal<HTMLElement>()
    const preferenceError = useSignal('')
    const actionError = useSignal('')
    const album = useComputed$(() => props.collection?.kind === 'album')
    const {
      state,
      sources,
      query,
      scope,
      total: count,
      loadRange,
      refresh,
    } = useGroupedCatalog({
      view: 'tracks',
      searchSummary: true,
      get collection() {
        return props.collection
      },
    })
    const display = useComputed$(() => {
      const visible = !query.value.collapse || preferences.source.visible
      return { ...preferences, source: { ...preferences.source, visible } }
    })
    const columns = useComputed$(() => {
      const headings = album.value
        ? ALBUM_COLUMNS.filter((id) => id !== 'source' || display.value.source.visible).map((id) =>
            SONG_COLUMNS.find((column) => column.id === id)!
          )
        : SONG_COLUMNS.filter((column) => display.value[column.id].visible)
      return { headings, ids: [...headings.map(({ id }) => id), 'queue' as const] }
    })
    const headingArtwork = useComputed$(() => {
      const first = aggregateItemAt(state, 0)
      if (first?.kind !== 'tracks') return ''
      const song = groupSong(first)
      if (!song.visualsPath) return ''
      return parseJellyfinId(song.id) ? song.visualsPath : convertFileSrc(song.visualsPath)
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
        const saved = JSON.parse(localStorage.getItem(COLUMN_STORAGE_KEY) || 'null')
        Object.assign(preferences, columnPreferences(saved))
      } catch {
        preferenceError.value = 'Saved columns could not be loaded. Default columns are shown.'
      }
      if (root.value) {
        cleanup(
          bindColumnResize(root.value, (id, width) => {
            preferences[id].width = width
            void save()
          })
        )
      }
    })

    const play = $(async (index: number, expectedId?: string, copy?: CatalogCopy) => {
      const item = aggregateItemAt(state, index)
      if (item?.kind !== 'tracks' || (expectedId && groupSong(item).id !== expectedId)) return
      const request = state.metadata?.query ?? query.value
      const start = Math.floor(index / AGGREGATE_PAGE_SIZE) * AGGREGATE_PAGE_SIZE
      const items = state.pages[String(start / AGGREGATE_PAGE_SIZE)].filter(
        (row): row is GroupTrack => row.kind === 'tracks'
      )
      const window = { items, revision: state.revision, total: state.total, start, index: index - start, copy }
      const label = state.metadata?.collection?.name || 'Library'
      const kind = request.collection?.kind ?? 'library'
      actionError.value = ''
      try {
        await actions.playSelection(
          $((signal: AbortSignal) => prepareGroupedPlayback(request, { kind, label }, signal, window))
        )
      } catch (error) {
        actionError.value = parseJellyfinId(copy?.id ?? groupSong(item).id)
          ? jellyfinError(error)
          : 'Could not play this track. Try again.'
      }
    })

    const enqueue = $(async (index: number, expectedId?: string) => {
      const item = aggregateItemAt(state, index)
      if (item?.kind !== 'tracks') return
      const song = groupSong(item)
      if (expectedId && song.id !== expectedId) return
      actionError.value = ''
      try {
        await actions.enqueueSong(song)
      } catch {
        actionError.value = 'Could not add this track to the queue.'
      }
    })
    const { cursor, select } = useCatalogCursor(count, scope, play, loadRange, enqueue)

    const rate = $(async (song: Song, rating: Song['favorRating']) => {
      try {
        await updateFavoriteRating(song.id, rating)
        store.libraryCatalog.refreshKey += 1
        song.favorRating = rating
        actionError.value = ''
      } catch {
        actionError.value = 'Could not update this favorite rating.'
      }
    })

    return (
      <section
        class={props.collection ? 'songs-library focused-collection' : 'songs-library'}
        data-album-songs={album.value || undefined}
        data-source-column={display.value.source.visible || undefined}
        ref={root}
        style={album.value ? undefined : columnLayout(display.value)}
      >
        {props.collection ? (
          <GroupedCollectionHeader
            collection={props.collection}
            heading={state.metadata?.collection}
            query={query.value}
            sources={sources.value}
            count={count.value}
            artwork={headingArtwork.value}
            loading={state.status === 'loading'}
            onView$={props.onView$}
          />
        ) : (
          <PageToolbar title="Songs">
            {sources.value.some((source) => source.kind === 'jellyfin') && (
              <button type="button" onClick$={refresh}>
                Refresh music
              </button>
            )}
            <details class="songs-column-menu">
              <summary>Columns</summary>
              <div class="songs-column-options">
                {SONG_COLUMNS.map((column) => (
                  <label key={column.id}>
                    <input
                      type="checkbox"
                      checked={display.value[column.id].visible}
                      disabled={column.id === 'title' || (column.id === 'source' && !query.value.collapse)}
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
        {!props.collection && <LibraryScopeNotice />}
        <GroupedCatalogFeedback
          error={state.error}
          onRetry$={refresh}
          pending={state.status === 'loading'}
          indexing={state.indexing}
          unavailable={state.metadata?.sourceUnavailable}
          count={count.value}
          noun="songs"
          search={query.value.q}
        />
        {(preferenceError.value || actionError.value) && (
          <p role="status" class="songs-preference-error">
            {actionError.value || preferenceError.value}
          </p>
        )}
        <SongTable
          label={props.collection ? state.metadata?.collection?.name || 'Collection tracks' : 'Music library'}
          sourceGutter={false}
          count={count.value}
          onRangeChange={loadRange}
          scrollToRow={cursor.value}
          renderItem={component$(({ index, style }) => {
            const row = aggregateItemAt(state, index)
            if (row?.kind !== 'tracks') return <div style={{ ...style, height: `${SONG_ROW_HEIGHT}px` }} />
            const song = groupSong(row)
            const playing = row.copies.some((copy) => copy.id === store.playback.current?.id)
            return (
              <SongRow
                key={song.id}
                sourceGutter={false}
                copies={{ origins: row.copies, sources: sources.value }}
                artistDestination={row.artistId ? { kind: 'artist', group: row.artistId } : undefined}
                albumDestination={
                  row.albumId ? { kind: 'album', group: row.albumId, copyId: row.albumCopyId ?? undefined } : undefined
                }
                index={index}
                song={song}
                style={style}
                columns={columns.value.ids}
                selected={cursor.value === index}
                playing={playing}
                playingSourceId={playing ? store.playback.current?.id : undefined}
                onPlayCopy$={$(async (copy: CatalogCopy) => {
                  await select(index)
                  await play(index, song.id, copy)
                })}
                onPlay$={$(async () => {
                  await select(index)
                  await play(index, song.id)
                })}
                onQueue$={$(() => enqueue(index, song.id))}
                onRate$={parseJellyfinId(song.id) ? undefined : $((rating) => rate(song, rating))}
              />
            )
          })}
          renderHeader={component$(() => (
            <>
              {columns.value.headings.map((column) => {
                const ascending = store.sorting === `${column.id}-asc`
                const descending = store.sorting === `${column.id}-desc`
                const sorted = ascending || descending
                return (
                  <div
                    key={column.id}
                    class="songs-column-heading"
                    role="columnheader"
                    aria-sort={sorted && !album.value ? (ascending ? 'ascending' : 'descending') : undefined}
                  >
                    {column.id === 'duration' || column.id === 'source' || album.value ? (
                      <span class="songs-column-label">{column.label}</span>
                    ) : (
                      <button
                        type="button"
                        class="songs-column-label"
                        onClick$={() => {
                          store.sorting = `${column.id}-${ascending ? 'desc' : 'asc'}` as Store['sorting']
                        }}
                      >
                        <span>{column.label}</span>
                        {descending && <ArrowDown />}
                        {ascending && <ArrowUp />}
                      </button>
                    )}
                    {!album.value && (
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
                    )}
                  </div>
                )
              })}
              <span role="columnheader" aria-label="Queue" />
            </>
          ))}
        />
      </section>
    )
  }
)
