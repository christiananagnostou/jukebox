import { $, component$, useComputed$, useContext, useSignal } from '@builder.io/qwik'
import type { QRL, Signal } from '@builder.io/qwik'
import { convertFileSrc } from '@tauri-apps/api/core'

import type { Song } from '~/App'
import { EmptyState } from '~/components/Shared/EmptyState'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useCatalogCursor } from '~/hooks/useCatalogCursor'
import { useGroupedCatalog } from '~/hooks/useGroupedCatalog'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import {
  groupSong,
  type CatalogCopy,
  type GroupCollection,
  type GroupTrack,
  type ListenQuery,
} from '~/services/catalog-groups'
import { prepareGroupedPlayback } from '~/services/grouped-playback'
import { jellyfinError, parseJellyfinId } from '~/services/jellyfin'
import { AGGREGATE_PAGE_SIZE, aggregateItemAt } from '~/services/library-client'
import { rateLocalSong } from '~/services/library-db'

import type { ArtistView } from './CollectionControls'
import { CopyChoices } from './CopyChoices'
import { catalogEmptyState, GroupedCatalogFeedback } from './GroupedCatalogFeedback'
import { GroupedCollectionHeader } from './GroupedCollectionHeader'
import { LibraryScopeNotice } from './LibraryScopeNotice'
import { SongRow } from './SongRow'
import { SongTable, SONG_ROW_HEIGHT } from './SongTable'

export function useCatalogTracks(props: { collection?: GroupCollection; listen?: Signal<ListenQuery> }) {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const actionError = useSignal('')
  const catalog = useGroupedCatalog({
    view: 'tracks',
    get collection() {
      return props.collection
    },
    listen: props.listen,
  })
  const { state, query, scope, total: count, loadRange } = catalog
  const play = $(async (index: number, expectedId?: string, copy?: CatalogCopy) => {
    const item = aggregateItemAt(state, index)
    if (item?.kind !== 'tracks' || (expectedId && groupSong(item).id !== expectedId)) return
    const request = state.metadata?.query ?? query.value
    const start = Math.floor(index / AGGREGATE_PAGE_SIZE) * AGGREGATE_PAGE_SIZE
    const items = state.pages[String(start / AGGREGATE_PAGE_SIZE)].filter(
      (row): row is GroupTrack => row.kind === 'tracks'
    )
    const window = { items, revision: state.revision, total: state.total, start, index: index - start, copy }
    const label =
      state.metadata?.collection?.name ||
      (request.listen?.kind === 'radio' ? 'Library radio' : request.listen ? 'Rewind' : 'Library')
    const kind = request.collection?.kind ?? (request.listen ? 'collection' : 'library')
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
      await rateLocalSong(store, song, rating)
      actionError.value = ''
    } catch {
      actionError.value = 'Could not update this favorite rating.'
    }
  })

  return { ...catalog, play, enqueue, cursor, select, rate, actionError }
}

export const CatalogTrackTable = component$<{ tracks: ReturnType<typeof useCatalogTracks>; emptyMessage?: string }>(
  ({ tracks, emptyMessage }) => {
    const store = useContext(StoreContext)
    const {
      state,
      sources,
      query,
      total: count,
      reportedCount,
      loadRange,
      refresh,
      play,
      enqueue,
      cursor,
      select,
      rate,
      actionError,
    } = tracks
    return (
      <>
        <GroupedCatalogFeedback state={state} query={query.value} onRetry$={refresh} />
        {actionError.value && (
          <p role="status" class="songs-preference-error">
            {actionError.value}
          </p>
        )}
        <SongTable
          label={
            state.metadata?.collection?.name ||
            (query.value.collection ? 'Collection tracks' : query.value.listen ? 'Listen tracks' : 'Music library')
          }
          sortable={!query.value.listen && query.value.collection?.kind !== 'album'}
          count={count.value}
          onRangeChange={loadRange}
          scrollToRow={cursor.value}
          renderItem={component$(({ index, style }) => {
            const row = aggregateItemAt(state, index)
            if (row?.kind !== 'tracks') return <div style={{ ...style, height: `${SONG_ROW_HEIGHT}px` }} />
            const song = groupSong(row)
            const playback = store.playback
            const playing =
              row.copies.some((copy) => copy.id === playback.current?.id) &&
              (query.value.listen?.kind !== 'rewind' ||
                playback.currentContextIndex === null ||
                playback.context.length !== count.value ||
                playback.source?.label !== 'Rewind' ||
                playback.currentContextIndex === index)
            return (
              <SongRow
                key={`${index}:${song.id}`}
                artistDestination={row.artistId ? { kind: 'artist', group: row.artistId } : undefined}
                albumDestination={
                  row.albumId ? { kind: 'album', group: row.albumId, copyId: row.albumCopyId ?? undefined } : undefined
                }
                index={index}
                song={song}
                style={style}
                selected={cursor.value === index}
                playing={playing}
                playingSourceId={playing ? store.playback.current?.id : undefined}
                onPlay$={$(async () => {
                  await select(index)
                  await play(index, song.id)
                })}
                onQueue$={$(() => enqueue(index, song.id))}
                onRate$={parseJellyfinId(song.id) ? undefined : $((rating) => rate(song, rating))}
              >
                {row.copies.length > 1 && (
                  <CopyChoices
                    q:slot="copies"
                    name={song.title}
                    copies={row.copies}
                    sources={sources.value}
                    onPlay$={$(async (copy) => {
                      await select(index)
                      await play(index, song.id, copy)
                    })}
                  />
                )}
              </SongRow>
            )
          })}
        >
          {reportedCount.value === 0 &&
            (emptyMessage ? <EmptyState message={emptyMessage} /> : catalogEmptyState(query.value))}
        </SongTable>
      </>
    )
  }
)

export const CatalogSongs = component$<{ collection?: GroupCollection; onView$?: QRL<(view: ArtistView) => void> }>(
  (props) => {
    const tracks = useCatalogTracks(props)
    const { state, sources, query, reportedCount, play } = tracks
    const headingArtwork = useComputed$(() => {
      const first = aggregateItemAt(state, 0)
      if (first?.kind !== 'tracks') return ''
      const song = groupSong(first)
      if (!song.visualsPath) return ''
      return parseJellyfinId(song.id) ? song.visualsPath : convertFileSrc(song.visualsPath)
    })

    return (
      <section class={props.collection ? 'songs-library focused-collection' : 'songs-library'}>
        {props.collection ? (
          <GroupedCollectionHeader
            collection={props.collection}
            state={state}
            query={query.value}
            sources={sources.value}
            artwork={headingArtwork.value}
            onPlayFromStart$={
              state.status === 'ready' && !state.metadata?.query.q && aggregateItemAt(state, 0)
                ? $(() => play(0))
                : undefined
            }
            onView$={props.onView$}
          />
        ) : (
          <PageToolbar
            title="Songs"
            items={reportedCount.value !== undefined ? { count: reportedCount.value, unit: 'song' } : undefined}
          />
        )}
        {!props.collection && <LibraryScopeNotice />}
        <CatalogTrackTable tracks={tracks} />
      </section>
    )
  }
)
