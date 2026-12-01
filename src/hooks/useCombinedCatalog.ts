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
  type QRL,
  type Signal,
} from '@builder.io/qwik'
import { useLocation } from '@builder.io/qwik-city'

import type { Store } from '~/App'
import { StoreContext } from '~/routes/layout'
import { catalogLayout, catalogRanges, catalogSlot, type CatalogLayout } from '~/services/combined-catalog'
import { jellyfinBrowseCache } from '~/services/jellyfin'
import {
  aggregateItemAt,
  OffsetPager,
  type AggregateCatalogState,
  type AggregatePage,
  type AggregateQuery,
  type LiveOffsetPage,
} from '~/services/library-client'
import { resolveMusicScope, type MusicSource } from '~/services/music-sources'

export type CombinedQuery = AggregateQuery & { sort: Store['sorting'] }
type CatalogState<Item> = Record<string, AggregateCatalogState<Item>>

export function combinedItemAt<Item>(layout: CatalogLayout, state: CatalogState<Item>, index: number) {
  const slot = catalogSlot(layout, index)
  if (!slot) return
  const catalog = state[slot.id]
  const item = catalog && aggregateItemAt(catalog, slot.offset)
  return item && { ...slot, item }
}

interface CatalogReader<Item> {
  generation: number
  pager: OffsetPager<Item, CombinedQuery>
  refreshKey: number
  queryKey: string
}

export function useCombinedCatalog<Item>(
  read: QRL<(source: MusicSource, query: CombinedQuery) => Promise<AggregatePage<Item> | LiveOffsetPage<Item>>>,
  direction: Signal<AggregateQuery['direction']>,
  options: { noun: 'songs' | 'artists' | 'albums'; source?: MusicSource; artist?: string; search?: string }
) {
  const store = useContext(StoreContext)
  const location = useLocation()
  const state = useStore<CatalogState<Item>>({})
  const sources = useComputed$(() =>
    options.source
      ? [options.source]
      : store.musicSources.preference.state === 'ready'
        ? resolveMusicScope(store.musicSources).sources
        : []
  )
  const layout = useComputed$(() =>
    catalogLayout(sources.value.map(({ id }) => ({ id, total: state[id]?.total ?? 0 })))
  )
  const readers = useSignal<NoSerialize<Map<string, CatalogReader<Item>>>>()
  const visible = useSignal({ start: 0, end: 0 })
  const query = useComputed$(() => ({
    q: options.search ?? store.catalogSearch,
    artist: options.artist,
    sort: store.sorting,
    direction: direction.value,
  }))
  const errors = useComputed$(() => sources.value.filter(({ id }) => state[id]?.status === 'error'))
  const indexing = useComputed$(() => sources.value.some(({ id }) => state[id]?.indexing))
  const pending = useComputed$(
    () =>
      (!options.source && store.musicSources.preference.state === 'restoring') ||
      sources.value.some(({ id }) => !state[id] || state[id].status === 'loading')
  )

  useTask$(({ track }) => {
    const enabled = track(() => !options.source)
    const path = track(() => location.url.pathname.replace(/\/$/, ''))
    const count = track(() => layout.value.total)
    const loading = track(() => pending.value)
    const hasErrors = track(() => errors.value.length > 0)
    const building = track(() => indexing.value)
    if (enabled && path === `/${options.noun}`) {
      store.searchSummary = {
        key: path,
        text: (!loading && !hasErrors && !building) || count ? `${count.toLocaleString()} ${options.noun}` : '',
      }
    }
  })

  useVisibleTask$(
    ({ cleanup }) => {
      const mounted = new Map<string, CatalogReader<Item>>()
      readers.value = noSerialize(mounted)
      cleanup(() => mounted.forEach(({ pager }) => pager.dispose()))
    },
    { strategy: 'document-ready' }
  )

  useVisibleTask$(
    ({ track }) => {
      const mounted = track(() => readers.value)
      const active = track(() => sources.value)
      const current = track(() => query.value)
      const queryKey = JSON.stringify(current)
      const localRefreshKey = track(() => store.libraryCatalog.refreshKey)
      const remoteRefreshKey = track(() => store.jellyfinCatalogRefreshKey)
      const remoteGeneration = track(() => store.musicSources.jellyfin.generation)
      if (!mounted) return
      const selected = new Set(active.map(({ id }) => id))
      for (const [id, reader] of mounted) {
        if (!selected.has(id) || (reader.generation >= 0 && reader.generation !== remoteGeneration)) {
          reader.pager.dispose()
          mounted.delete(id)
          delete state[id]
        }
      }
      for (const source of active) {
        const refreshKey = source.kind === 'local' ? localRefreshKey : remoteRefreshKey
        const existing = mounted.get(source.id)
        if (existing) {
          if (existing.queryKey !== queryKey) {
            existing.queryKey = queryKey
            existing.refreshKey = refreshKey
            void existing.pager.reset(current)
          } else if (existing.refreshKey !== refreshKey) {
            existing.refreshKey = refreshKey
            const range = catalogRanges(layout.value, visible.value.start, visible.value.end).get(source.id)
            void existing.pager.refresh(range?.start ?? 0, range?.end ?? 0)
          }
          continue
        }
        state[source.id] = { error: '', pages: {}, revision: 0, status: 'loading', total: 0 }
        const pager = new OffsetPager<Item, CombinedQuery>(state[source.id], (page) => read(source, page))
        mounted.set(source.id, {
          pager,
          refreshKey,
          queryKey,
          generation: source.kind === 'local' ? -1 : remoteGeneration,
        })
        void pager.reset(current)
      }
    },
    { strategy: 'document-ready' }
  )

  const loadRange = $(async (start: number, end: number) => {
    visible.value = { start, end }
    await Promise.all(
      [...catalogRanges(layout.value, start, end)].map(([id, range]) =>
        readers.value?.get(id)?.pager.ensureRange(range.start, range.end)
      )
    )
  })
  const refresh = $(async (source: MusicSource) => {
    if (source.kind === 'jellyfin') jellyfinBrowseCache.clearSource(source)
    const range = catalogRanges(layout.value, visible.value.start, visible.value.end).get(source.id)
    await readers.value?.get(source.id)?.pager.refresh(range?.start ?? 0, range?.end ?? 0)
  })

  return { sources, state, layout, query, errors, pending, indexing, loadRange, refresh }
}
