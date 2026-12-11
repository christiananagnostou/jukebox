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
  type Signal,
} from '@builder.io/qwik'

import type { ListItemStyle } from '~/App'
import { SongTable } from '~/components/library/SongTable'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useJellyfinTrackMetadata } from '~/hooks/useJellyfinTrackMetadata'
import { useDebouncedSearch } from '~/hooks/useLibrarySearch'
import { usePlaylistRefresh } from '~/hooks/usePlaylistRefresh'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import {
  BUILT_IN_COLLECTION_PAGE_SIZE,
  builtInCollectionItemAt,
  builtInCollectionPageAt,
  collectionPlayback,
  jellyfinCollectionTrackIds,
  type BuiltInCollectionCatalogState,
  type BuiltInCollectionKind,
  BuiltInCollectionPager,
} from '~/services/library-client'
import { normalizeCatalogSearch } from '~/services/library-search'
import { musicScope, resolveMusicScope, scopeIncludesLocal } from '~/services/music-sources'
import { getErrorMessage } from '~/utils/Errors'

import { builtInCollectionDefinition } from './built-in-collections'
import { CollectionTrackRow } from './CollectionTrackRow'
import PlaylistTrackSearch, { emptyPlaylist, FindLibraryTerm } from './PlaylistTrackSearch'

function collectionState(): BuiltInCollectionCatalogState {
  return { error: '', pages: {}, revision: '', status: 'loading', total: 0 }
}

export default component$((props: { kind: BuiltInCollectionKind; search: Signal<string> }) => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const catalog = useStore(collectionState())
  const pager = useSignal<NoSerialize<BuiltInCollectionPager>>()
  const state = useStore({ playbackError: '' })
  const search = props.search
  const query = useDebouncedSearch(search)
  const definition = builtInCollectionDefinition(props.kind)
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
    const q = track(() => query.value)
    const indexed = track(() => store.jellyfinCatalogRefreshKey)
    const sources = track(() => resolveMusicScope(store.musicSources).sources)
    if (!controller || preference !== 'ready') return
    state.playbackError = ''
    void controller.reset(
      selectedKind,
      q ? sources.map((s) => s.id) : scope.kind === 'selected' ? scope.sourceIds : undefined,
      `${catalogRevision}:${revision}:${connection}:${indexed}`,
      q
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

  const pending = catalog.status === 'loading' || query.value !== normalizeCatalogSearch(search.value)
  return (
    <section class="flex min-h-0 flex-1 flex-col" aria-label={definition.label}>
      <PageToolbar title={definition.label} secondary>
        <FindLibraryTerm search={search} />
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

      <SongTable
        count={catalog.total}
        label={definition.label}
        collectionColumn={definition.column}
        onRangeChange={$((start, end) => {
          range.value = { start, end }
          return pager.value?.ensureRange(start, end)
        })}
        renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
          const item = builtInCollectionItemAt(catalog, index)
          if (!item) return null
          return (
            <CollectionTrackRow
              item={item}
              remote={remote.tracks.value}
              index={index}
              style={style}
              onRetry$={remote.retry}
              onPlay$={$(() => playItem(index))}
              onError$={$((message) => {
                state.playbackError = message
              })}
            />
          )
        })}
      >
        {catalog.status === 'loading' && !catalog.total && !query.value && (
          <p class="m-auto text-sm text-slate-400" role="status">
            Loading collection…
          </p>
        )}
        {!pending &&
          catalog.status === 'ready' &&
          !catalog.total &&
          emptyPlaylist(
            query.value,
            props.kind === 'never_played' && !scopeIncludesLocal(store.musicSources)
              ? 'Select On this device in Sources to see unplayed tracks.'
              : definition.emptyMessage
          )}
      </SongTable>
      <PlaylistTrackSearch search={search} pending={pending} />
    </section>
  )
})
