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
import TrackMetadataCells from '~/components/library/TrackMetadataCells'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import VirtualList from '~/components/Shared/VirtualList'
import { useJellyfinTrackMetadata } from '~/hooks/useJellyfinTrackMetadata'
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

const ROW_HEIGHT = 52
const HISTORY_GRID_CLASS = 'grid grid-cols-[36px_minmax(0,1.2fr)_minmax(0,.8fr)_minmax(0,.8fr)_96px_54px_132px]'
const FAVORITES_GRID_CLASS = 'grid grid-cols-[36px_minmax(0,1.2fr)_minmax(0,.8fr)_minmax(0,.8fr)_96px_64px]'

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
  const grid = favorites ? FAVORITES_GRID_CLASS : HISTORY_GRID_CLASS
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

      <div
        class={`${grid} min-h-[30px] border-b border-gray-700 text-xs text-slate-400`}
        style={{ paddingRight: 'var(--scrollbar-width)' }}
      >
        <span class="flex items-center px-2">#</span>
        <span class="flex items-center border-l border-gray-700 px-3">Title</span>
        <span class="flex items-center border-l border-gray-700 px-3">Artist</span>
        <span class="flex items-center border-l border-gray-700 px-3">Album</span>
        <span class="flex items-center border-l border-gray-700 px-3">Source</span>
        {favorites ? (
          <span class="flex items-center border-l border-gray-700 px-3">Rating</span>
        ) : (
          <>
            <span class="flex items-center justify-end border-l border-gray-700 px-3">Plays</span>
            <span class="flex items-center border-l border-gray-700 px-3">Last played</span>
          </>
        )}
      </div>

      <div class="relative min-h-0 flex-1">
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
        <VirtualList
          numItems={catalog.total}
          itemHeight={ROW_HEIGHT}
          onRangeChange={$((start, end) => {
            range.value = { start, end }
            return pager.value?.ensureRange(start, end)
          })}
          renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
            const item = builtInCollectionItemAt(catalog, index)
            if (!item) return <div class="bg-gray-900" style={{ ...style, height: `${ROW_HEIGHT}px` }} />
            const song = collectionSong(item.track, remote.tracks.value)
            const jellyfin = 'sourceId' in item.track
            const remoteTrack = remote.tracks.value[item.track.id]
            const title = song
              ? song.title || song.file || 'Untitled track'
              : remoteTrack?.state === 'unavailable'
                ? 'Unavailable track'
                : 'Loading track…'
            return (
              <div
                key={`${props.kind}:${item.track.id}`}
                class={`${grid} border-b border-gray-800 text-sm`}
                style={{ ...style, height: `${ROW_HEIGHT}px` }}
              >
                <span class="flex items-center px-2 tabular-nums text-slate-500">{index + 1}</span>
                <button
                  type="button"
                  class="flex min-w-0 items-center border-l border-gray-800 px-3 text-left hover:bg-gray-800 disabled:cursor-not-allowed disabled:text-slate-500"
                  onClick$={() => playItem(index)}
                  disabled={!song}
                  aria-label={song ? `Play ${title} by ${song.artist || 'Unknown artist'}` : title}
                >
                  <span class="truncate">{title}</span>
                </button>
                <TrackMetadataCells artist={song?.artist || ''} album={song?.album || ''} song={song} />
                <span class="flex min-w-0 items-center border-l border-gray-800 px-3 text-xs text-slate-400">
                  {jellyfin ? (
                    <JellyfinTrackAvailability track={remoteTrack} onRetry$={() => remote.retry(item.track.id)} />
                  ) : (
                    <span class="truncate" title="On this device">
                      On this device
                    </span>
                  )}
                </span>
                {favorites ? (
                  <span class="flex items-center justify-center border-l border-gray-800 text-xs text-slate-400">
                    {item.favoriteRating}
                  </span>
                ) : (
                  <>
                    <span class="flex items-center justify-end border-l border-gray-800 px-3 tabular-nums text-slate-400">
                      {item.playCount}
                    </span>
                    <span class="flex items-center border-l border-gray-800 px-3 text-xs tabular-nums text-slate-500">
                      {formatLastPlayed(item.lastPlayedAt)}
                    </span>
                  </>
                )}
              </div>
            )
          })}
        />
      </div>
    </section>
  )
})
