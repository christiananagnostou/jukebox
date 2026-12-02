import { $, component$, useComputed$, useContext, useSignal, useStore, useVisibleTask$ } from '@builder.io/qwik'

import type { Song, Store } from '~/App'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { ArrowDown } from '~/components/svg/ArrowDown'
import { ArrowUp } from '~/components/svg/ArrowUp'
import { useCatalogCursor } from '~/hooks/useCatalogCursor'
import { combinedItemAt, useCombinedCatalog } from '~/hooks/useCombinedCatalog'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { jellyfinCatalogQuery, queryJellyfinCatalog } from '~/services/catalog-browse'
import {
  captureCatalogContinuation,
  captureMixedContinuation,
  type CatalogPlaybackSource,
} from '~/services/catalog-continuation'
import { jellyfinError, jellyfinSong, parseJellyfinId } from '~/services/jellyfin'
import { AGGREGATE_PAGE_SIZE, catalogQuery, queryTracks } from '~/services/library-client'
import { updateFavoriteRating } from '~/services/library-db'
import { CatalogFeedback } from './CatalogFeedback'
import { LibraryScopeNotice } from './LibraryScopeNotice'
import { SongRow } from './SongRow'
import { SongTable, SONG_ROW_HEIGHT } from './SongTable'
import { bindColumnResize } from './column-resize'
import { COLUMN_STORAGE_KEY, MAX_COLUMN_WIDTH, SONG_COLUMNS, columnLayout, columnPreferences } from './columns'

export const CatalogSongs = component$(() => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const preferences = useStore(columnPreferences())
  const root = useSignal<HTMLElement>()
  const preferenceError = useSignal('')
  const actionError = useSignal('')
  const direction = useComputed$(() => (store.sorting === 'title-desc' ? 'desc' : 'asc'))
  const { layout, state, sources, query, pending, indexing, errors, loadRange, refresh } = useCombinedCatalog<Song>(
    $(async (source, request) =>
      source.kind === 'local'
        ? await queryTracks({ ...catalogQuery(request.q, request.sort), offset: request.offset, limit: request.limit })
        : await queryJellyfinCatalog(source, 'tracks', request, (item) => jellyfinSong(item))
    ),
    direction,
    { noun: 'songs' }
  )
  const scope = useComputed$(() => JSON.stringify([query.value, sources.value.map(({ id }) => id)]))
  const count = useComputed$(() => layout.value.total)
  const columns = useComputed$(() => {
    const headings = SONG_COLUMNS.filter((column) => preferences[column.id].visible)
    return { headings, ids: [...headings.map(({ id }) => id), 'queue' as const] }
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
    if (root.value) {
      cleanup(
        bindColumnResize(root.value, (id, width) => {
          preferences[id].width = width
          void save()
        })
      )
    }
  })

  const play = $(async (index: number, expectedId?: string) => {
    const row = combinedItemAt(layout.value, state, index)
    const source = sources.value.find(({ id }) => id === row?.id)
    if (!row || !source || (expectedId && row.item.id !== expectedId)) return
    const orderFor = (origin: typeof source): CatalogPlaybackSource => ({
      id: origin.id,
      total: state[origin.id].total,
      order:
        origin.kind === 'local'
          ? { kind: 'local', query: catalogQuery(query.value.q, query.value.sort), revision: state[origin.id].revision }
          : {
              kind: 'jellyfin',
              query: jellyfinCatalogQuery(origin, 'tracks', query.value),
              revision: state[origin.id].revision || undefined,
            },
    })
    const active = sources.value.filter(({ id }) => state[id]?.total)
    const mixed = active.length > 1
    let start: number
    let songs: Song[]
    if (mixed) {
      const available = (at: number) => combinedItemAt(layout.value, state, at)?.item
      start = index
      // Include recent history and enough already-loaded tracks for immediate playback.
      const before: Song[] = []
      for (let at = index - 1; at >= Math.max(0, index - 20); at--) {
        const song = available(at)
        if (!song) break
        before.push(song)
        start = at
      }
      songs = [...before.reverse(), row.item]
      for (let at = index + 1; songs.length < AGGREGATE_PAGE_SIZE; at++) {
        const song = available(at)
        if (!song) break
        songs.push(song)
      }
    } else {
      const catalog = state[source.id]
      const pageIndex = Math.floor(row.offset / AGGREGATE_PAGE_SIZE)
      start = pageIndex * AGGREGATE_PAGE_SIZE
      songs = catalog.pages[String(pageIndex)]
    }
    const origin = orderFor(source)
    const continuation = mixed
      ? captureMixedContinuation(active.map(orderFor), start, songs)
      : captureCatalogContinuation(origin.order, origin.total, start, songs)
    actionError.value = ''
    try {
      await actions.playSelection(
        $(() => ({
          index: index - start,
          songs,
          source: { kind: 'library', label: mixed ? 'Library' : source.label },
          continuation,
        }))
      )
    } catch (error) {
      actionError.value = source.kind === 'jellyfin' ? jellyfinError(error) : 'Could not play this track. Try again.'
    }
  })

  const enqueue = $(async (index: number, expectedId?: string) => {
    const row = combinedItemAt(layout.value, state, index)
    if (!row || (expectedId && row.item.id !== expectedId)) return
    actionError.value = ''
    try {
      await actions.enqueueSong(row.item)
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
    <section class="songs-library" ref={root} style={columnLayout(preferences)}>
      <PageToolbar title="Songs">
        {sources.value.some((source) => source.kind === 'jellyfin') && (
          <button type="button" onClick$={() => Promise.all(sources.value.map((source) => refresh(source)))}>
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
      <LibraryScopeNotice />
      <CatalogFeedback
        errors={errors.value}
        state={state}
        onRetry$={refresh}
        pending={pending.value}
        indexing={indexing.value}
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
        label="Music library"
        count={count.value}
        onRangeChange={loadRange}
        scrollToRow={cursor.value}
        renderItem={component$(({ index, style }) => {
          const song = combinedItemAt(layout.value, state, index)?.item
          if (!song) return <div style={{ ...style, height: `${SONG_ROW_HEIGHT}px` }} />
          return (
            <SongRow
              key={song.id}
              index={index}
              song={song}
              style={style}
              columns={columns.value.ids}
              selected={cursor.value === index}
              playing={store.playback.current?.id === song.id}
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
                  aria-sort={
                    sorted ? (sources.value.length > 1 ? 'other' : ascending ? 'ascending' : 'descending') : undefined
                  }
                >
                  {column.id === 'duration' ? (
                    <span class="songs-column-label">{column.label}</span>
                  ) : (
                    <button
                      type="button"
                      class="songs-column-label"
                      title={
                        sources.value.some((source) => source.kind === 'jellyfin')
                          ? column.id === 'title'
                            ? 'Sort by title within each source'
                            : `Sort local songs by ${column.label}`
                          : undefined
                      }
                      onClick$={() => {
                        store.sorting = `${column.id}-${ascending ? 'desc' : 'asc'}` as Store['sorting']
                      }}
                    >
                      <span>{column.label}</span>
                      {descending && <ArrowDown />}
                      {ascending && <ArrowUp />}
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
              )
            })}
            <span role="columnheader" aria-label="Queue" />
          </>
        ))}
      />
    </section>
  )
})
