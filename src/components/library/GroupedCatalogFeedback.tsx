import { component$, type QRL } from '@builder.io/qwik'

import { EmptyState } from '~/components/Shared/EmptyState'
import type { GroupedCatalogState } from '~/hooks/useGroupedCatalog'
import type { GroupQuery, GroupView } from '~/services/catalog-groups'

const catalogNoun = (view: GroupView) => (view === 'tracks' ? 'songs' : view)

export function catalogEmptyState({ view, q }: Pick<GroupQuery, 'view' | 'q'>) {
  const noun = catalogNoun(view)
  return <EmptyState message={q ? `No ${noun} match your search.` : `No ${noun} available.`} />
}

export const GroupedCatalogFeedback = component$<{
  state: Pick<GroupedCatalogState, 'error' | 'status' | 'indexing' | 'metadata'>
  query: Pick<GroupQuery, 'view' | 'q'>
  onRetry$: QRL<() => void>
}>(({ state, query, onRetry$ }) => {
  const unavailable = state.metadata?.sourceUnavailable
  return (
    <>
      {(state.error || unavailable) && (
        <div class="source-browse-message source-browse-error" role="status">
          <span>{state.error || 'Some Jellyfin libraries are unavailable.'}</span>
          <button type="button" class="page-utility-button" onClick$={onRetry$}>
            Retry
          </button>
        </div>
      )}
      {state.indexing && !query.q && (
        <p class="source-browse-message" role="status">
          Jellyfin is building its search index.
        </p>
      )}
      {state.status === 'loading' && (
        <span class="sr-only" role="status">
          Loading {catalogNoun(query.view)}…
        </span>
      )}
    </>
  )
})
