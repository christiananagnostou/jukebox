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

import { StoreContext } from '~/routes/layout'
import { jellyfinBrowseCache } from '~/services/jellyfin'
import {
  AggregatePager,
  type AggregateCatalogState,
  type AggregatePage,
  type AggregateQuery,
  type LiveOffsetPage,
} from '~/services/library-client'
import type { MusicSource } from '~/services/music-sources'

export function useSourceCatalog<Item, Source extends MusicSource>(
  props: { source: Source },
  read: QRL<(source: Source, query: AggregateQuery) => Promise<AggregatePage<Item> | LiveOffsetPage<Item>>>,
  direction: Signal<AggregateQuery['direction']>
) {
  const store = useContext(StoreContext)
  const state = useStore<AggregateCatalogState<Item>>({
    error: '',
    pages: {},
    revision: 0,
    status: 'loading',
    total: 0,
  })
  const pager = useSignal<NoSerialize<AggregatePager<Item>>>()
  const search = useComputed$(() => store.catalogSearch)
  const query = useSignal({ q: search.value, direction: direction.value })
  const revision = useSignal(store.libraryCatalog.refreshKey)
  const visible = useSignal({ start: 0, end: 0 })

  useVisibleTask$(
    ({ cleanup }) => {
      const source = props.source
      const controller = new AggregatePager(state, (query) => read(source, query))
      pager.value = noSerialize(controller)
      query.value = { q: search.value, direction: direction.value }
      void controller.reset(query.value)
      cleanup(() => controller.dispose())
    },
    { strategy: 'document-ready' }
  )

  useTask$(({ track }) => {
    const q = track(() => search.value)
    const order = track(() => direction.value)
    query.value = { q, direction: order }
    void pager.value?.reset(query.value)
  })

  useTask$(({ track }) => {
    const key = track(() => store.libraryCatalog.refreshKey)
    if (props.source.kind === 'local' && key !== revision.value) {
      revision.value = key
      void pager.value?.refresh(visible.value.start, visible.value.end)
    }
  })

  return {
    state,
    search,
    query,
    loadRange: $((start: number, end: number) => {
      visible.value = { start, end }
      return pager.value?.ensureRange(start, end)
    }),
    refresh: $(async () => {
      if (props.source.kind === 'jellyfin') jellyfinBrowseCache.clearSource(props.source)
      await pager.value?.refresh(visible.value.start, visible.value.end)
    }),
  }
}
