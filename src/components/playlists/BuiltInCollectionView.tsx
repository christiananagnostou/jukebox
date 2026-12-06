import {
  $,
  component$,
  noSerialize,
  useComputed$,
  useContext,
  useSignal,
  useStore,
  useTask$,
  useVisibleTask$,
  type NoSerialize,
} from '@builder.io/qwik'

import type { ListItemStyle } from '~/App'
import { JellyfinTrackAvailability } from '~/components/library/JellyfinTrackAvailability'
import { SongRow } from '~/components/library/SongRow'
import { SongTable } from '~/components/library/SongTable'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useJellyfinTrackMetadata } from '~/hooks/useJellyfinTrackMetadata'
import { usePlaylistRefresh } from '~/hooks/usePlaylistRefresh'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import {
  BUILT_IN_COLLECTION_PAGE_SIZE,
  builtInCollectionItemAt,
  builtInCollectionPageAt,
  collectionPlayback,
  collectionSong,
  jellyfinCollectionTrackIds,
  type BuiltInCollectionCatalogState,
  type BuiltInCollectionKind,
  BuiltInCollectionPager,
} from '~/services/library-client'
import { musicScope, scopeIncludesLocal } from '~/services/music-sources'
import { getErrorMessage } from '~/utils/Errors'

import { builtInCollectionDefinition, formatLastPlayed } from './built-in-collections'

function collectionState(): BuiltInCollectionCatalogState {
  return { error: '', pages: {}, revision: '', status: 'loading', total: 0 }
}

export default component$((props: { kind: BuiltInCollectionKind }) => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const catalog = useStore(collectionState())
  const pager = useSignal<NoSerialize<BuiltInCollectionPager>>()
  const state = useStore({ playbackError: '' })
  const definition = builtInCollectionDefinition(props.kind)
  const favorites = props.kind === 'favorites'
  const range = useSignal({ start: 0, end: 0 })
  const retainedIds = useComputed$(() => jellyfinCollectionTrackIds(Object.values(catalog.pages).flat()))
  const visibleIds = useComputed$(() => {
    const ids: string[] = []
    const { start, end } = range.value
    for (let index = start; index <= Math.min(end, catalog.total - 1); index += 1) {
      const item = builtInCollectionItemAt(catalog, index)
      if (item && 'sourceId' in item.track) ids.push(item.track.id)
    }
    return ids
  })
  const remote = useJellyfinTrackMetadata(retainedIds, visibleIds)

  useVisibleTask$(({ cleanup }) => {
    const controller = new BuiltInCollectionPager(catalog)
    pager.value = noSerialize(controller)
    cleanup(() => {
      controller.dispose()
      pager.value = undefined
    })
  })

  useTask$(({ track }) => {
    const selectedKind = track(() => props.kind)
    const controller = track(() => pager.value)
    const preference = track(() => store.musicSources.preference.state)
    const scope = track(() => musicScope(store.musicSources))
    const catalogRevision = track(() => store.libraryCatalog.refreshKey)
    const revision =
      selectedKind === 'favorites'
        ? track(() => store.jellyfinRatingsRevision)
        : track(() => store.listeningHistoryRevision)
    const connection = track(() => store.musicSources.jellyfin.generation)
    if (!controller || preference !== 'ready') return
    state.playbackError = ''
    void controller.reset(
      selectedKind,
      scope.kind === 'selected' ? scope.sourceIds : undefined,
      `${catalogRevision}:${revision}:${connection}`
    )
  })

  usePlaylistRefresh(
    $(async () => {
      await pager.value?.reload()
      if (catalog.error) throw new Error(catalog.error)
    })
  )

  const playItem = $(async (index: number) => {
    const playback = collectionPlayback(
      builtInCollectionPageAt(catalog, index),
      index % BUILT_IN_COLLECTION_PAGE_SIZE,
      remote.tracks.value
    )
    if (!playback) return
    state.playbackError = ''
    try {
      await storeActions.playSelection(
        $(() => ({ ...playback, source: { kind: 'collection', label: definition.label } }))
      )
    } catch (error) {
      state.playbackError = getErrorMessage(error)
    }
  })

  return (
    <section class="flex min-h-0 flex-1 flex-col" aria-label={definition.label}>
      <PageToolbar title={definition.label} secondary>
        <p class="text-xs tabular-nums text-slate-500">
          {catalog.total} {catalog.total === 1 ? 'track' : 'tracks'}
        </p>
      </PageToolbar>
      <div class="playlist-detail-status">
        <p class="text-xs text-slate-400">{definition.description}</p>
        {(catalog.error || state.playbackError) && (
          <p class="mt-3 text-xs text-red-300" role="alert">
            {catalog.error || state.playbackError}
          </p>
        )}
        {catalog.error && (
          <button class="page-toolbar-button mt-2" type="button" onClick$={() => pager.value?.reload()}>
            Retry
          </button>
        )}
      </div>

      <div class="relative flex min-h-0 flex-1 flex-col">
        {catalog.status === 'loading' && catalog.total === 0 && (
          <div class="grid h-full place-items-center p-8 text-sm text-slate-400">Loading collection…</div>
        )}
        {catalog.status === 'ready' && catalog.total === 0 && (
          <div class="grid h-full place-items-center p-8 text-center text-sm text-slate-400">
            <div>
              <p class="text-slate-300">This collection is empty.</p>
              <p class="mt-2">
                {props.kind === 'never_played' && !scopeIncludesLocal(store.musicSources)
                  ? 'Select On this device in Sources to see unplayed tracks.'
                  : definition.emptyMessage}
              </p>
            </div>
          </div>
        )}
        <SongTable
          count={catalog.total}
          label={definition.label}
          extraHeading={favorites ? 'Rating' : 'Play history'}
          onRangeChange={$((start, end) => {
            range.value = { start, end }
            return pager.value?.ensureRange(start, end)
          })}
          renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
            const item = builtInCollectionItemAt(catalog, index)
            if (!item) return null
            const song = collectionSong(item.track, remote.tracks.value)
            const jellyfin = 'sourceId' in item.track
            const remoteTrack = remote.tracks.value[item.track.id]
            const title = song
              ? song.title || song.file || 'Untitled track'
              : remoteTrack?.state === 'unavailable'
                ? 'Unavailable track'
                : 'Loading track…'
            return (
              <SongRow
                key={item.track.id}
                index={index}
                style={style}
                song={song ?? { id: item.track.id, title, artist: '', album: '' }}
                disabled={!song}
                playing={store.playback.current?.id === item.track.id}
                onPlay$={$(() => playItem(index))}
                onQueue$={
                  song
                    ? $(async () => {
                        try {
                          await storeActions.enqueueSong(song)
                        } catch (error) {
                          state.playbackError = getErrorMessage(error)
                        }
                      })
                    : undefined
                }
                extra
              >
                {jellyfin && !song && (
                  <JellyfinTrackAvailability track={remoteTrack} onRetry$={() => remote.retry(item.track.id)} />
                )}
                {favorites ? (
                  item.favoriteRating
                ) : (
                  <span title={formatLastPlayed(item.lastPlayedAt)}>
                    {item.playCount} plays · {formatLastPlayed(item.lastPlayedAt)}
                  </span>
                )}
              </SongRow>
            )
          })}
        />
      </div>
    </section>
  )
})
