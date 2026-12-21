import {
  $,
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

import type { AggregateCatalogState } from '~/App'
import { StoreContext } from '~/routes/layout'
import type {
  GroupCollection,
  GroupHeading,
  GroupItem,
  GroupQuery,
  GroupView,
  GroupWindow,
  ListenQuery,
  ListeningOverview,
} from '~/services/catalog-groups'
import { queryGroupedCatalog } from '~/services/desktop-catalog-groups'
import { catalogQuery, OffsetPager } from '~/services/library-client'
import { LIBRARY_SEARCH_DELAY_MS, normalizeCatalogSearch } from '~/services/library-search'
import { awaitingJellyfin, musicScope, resolveMusicScope, type MusicSourcesState } from '~/services/music-sources'

import { useLibrarySearch, useSearchActivity } from './useLibrarySearch'

interface PageMetadata {
  collection: GroupHeading | null
  sourceUnavailable: boolean
  query: GroupQuery
  overview?: ListeningOverview
}

export type GroupedCatalogState = AggregateCatalogState<GroupItem, PageMetadata>

function reportedCatalogCount(
  state: Pick<GroupedCatalogState, 'metadata' | 'status' | 'total' | 'indexing' | 'error'>,
  sources: MusicSourcesState
): number | undefined {
  if (!state.metadata) return
  if (state.total) return state.total
  if (
    state.status === 'ready' &&
    !state.error &&
    !state.indexing &&
    !state.metadata.sourceUnavailable &&
    !awaitingJellyfin(sources) &&
    !resolveMusicScope(sources).unavailableIds.length &&
    !(musicScope(sources).kind === 'all' && sources.jellyfin.state === 'unavailable')
  )
    return 0
}

export function useGroupedCatalog(options: {
  view: GroupView
  collection?: GroupCollection
  listen?: Signal<ListenQuery>
}) {
  const store = useContext(StoreContext)
  const { term } = useLibrarySearch()
  const detailSearch = useSignal('')
  const state = useStore<GroupedCatalogState>({
    pages: {},
    error: '',
    total: 0,
    revision: 0,
    status: 'loading',
  })
  const pager = useSignal<NoSerialize<OffsetPager<GroupItem, GroupWindow, PageMetadata>>>()
  const observed = useSignal<{ request: string; revision: string }>()
  const range = useSignal({ start: 0, end: 0 })
  const sources = useComputed$(() => {
    if (store.musicSources.preference.state !== 'ready') return []
    const selected = resolveMusicScope(store.musicSources).sources
    const listen = options.listen?.value
    return listen?.kind === 'day' && listen.sourceKind ? selected.filter((s) => s.kind === listen.sourceKind) : selected
  })
  const query = useComputed$<GroupQuery>(() => {
    const view = options.view
    const collection = options.collection
    const listen = options.listen?.value
    const sort = listen
      ? catalogQuery('', 'default')
      : catalogQuery(collection ? detailSearch.value : store.catalogSearch, store.sorting)
    return {
      ...sort,
      direction: view === 'artists' ? (store.sorting === 'artist-desc' ? 'desc' : 'asc') : sort.direction,
      sourceIds: sources.value.map(({ id }) => id),
      view,
      collection,
      listen,
      collapse: store.settings.collapseDuplicateCopies ?? true,
    }
  })
  const scope = useComputed$(() => JSON.stringify(query.value))
  const total = useComputed$(() => state.total)
  const reportedCount = useComputed$(() => {
    if (!options.listen && !state.total && state.metadata?.query.q !== normalizeCatalogSearch(term.value)) return
    return reportedCatalogCount(state, store.musicSources)
  })
  useSearchActivity(
    useComputed$(
      () =>
        (!options.listen && normalizeCatalogSearch(term.value) !== query.value.q) ||
        state.status === 'loading' ||
        state.status === 'refreshing' ||
        Boolean(state.indexing) ||
        awaitingJellyfin(store.musicSources)
    )
  )

  useTask$(({ track, cleanup }) => {
    const value = track(() => (options.collection && normalizeCatalogSearch(term.value)) || '')
    if (value === detailSearch.value) return
    const timer = setTimeout(() => (detailSearch.value = value), LIBRARY_SEARCH_DELAY_MS)
    cleanup(() => clearTimeout(timer))
  })

  useVisibleTask$(
    ({ track, cleanup }) => {
      const generation = track(() => store.musicSources.jellyfin.generation)
      const reader = new OffsetPager<GroupItem, GroupWindow, PageMetadata>(state, async (request) => {
        const { offset, limit, ...query } = request
        const version = `${generation}:${store.libraryCatalog.refreshKey}:${store.jellyfinCatalogRefreshKey}`
        const { collection, sourceUnavailable, overview, ...page } = await queryGroupedCatalog(
          { ...query, offset, limit },
          version
        )
        return { ...page, metadata: { collection, sourceUnavailable, overview, query } }
      })
      pager.value = noSerialize(reader)
      cleanup(() => reader.dispose())
    },
    { strategy: 'document-ready' }
  )

  useVisibleTask$(
    ({ track, cleanup }) => {
      const reader = track(() => pager.value)
      const params = track(() => query.value)
      const ready = track(() => store.musicSources.preference.state === 'ready')
      const localRevision = track(() => store.libraryCatalog.refreshKey)
      const remoteRevision = track(() => store.jellyfinCatalogRefreshKey)
      if (!ready || !reader) return
      const request = JSON.stringify(params)
      const history = params.listen?.kind === 'overview' ? track(() => store.listeningHistoryRevision) : 0
      const revision = [localRevision, remoteRevision, history].join('/')
      const previous = observed.value
      observed.value = { request, revision }
      const shown = state.metadata?.query
      const preserve =
        shown &&
        shown.view === params.view &&
        shown.q === params.q &&
        JSON.stringify(shown.listen) === JSON.stringify(params.listen) &&
        shown.collapse === params.collapse &&
        JSON.stringify(shown.collection) === JSON.stringify(params.collection) &&
        shown.sourceIds.every((id) => params.sourceIds.includes(id))
      if (previous?.request === request && previous.revision !== revision)
        void reader.refresh(range.value.start, range.value.end)
      else if (previous?.request !== request && preserve) void reader.transition(params, 0, 0)
      else {
        void reader.reset(params)
        if (params.q && params.sourceIds.includes('local') && params.sourceIds.length > 1) {
          const timer = setTimeout(() => {
            void reader.previewFirstPage({ ...params, sourceIds: ['local'] }).catch(() => {})
          }, 180)
          cleanup(() => clearTimeout(timer))
        }
      }
    },
    { strategy: 'document-ready' }
  )

  const loadRange = $(async (start: number, end: number) => {
    range.value = { start, end }
    await pager.value?.ensureRange(start, end)
  })
  const refresh = $(async () => {
    await pager.value?.refresh(range.value.start, range.value.end)
  })
  return { query, scope, sources, state, total, reportedCount, loadRange, refresh }
}
