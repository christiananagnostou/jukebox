import { component$, type QRL } from '@builder.io/qwik'

import type { GroupedCatalogState } from '~/hooks/useGroupedCatalog'
import type { GroupQuery } from '~/services/catalog-groups'

export const GroupedCatalogFeedback = component$<{
  state: Pick<GroupedCatalogState, 'error' | 'status' | 'indexing' | 'total' | 'metadata'>
  query: Pick<GroupQuery, 'view' | 'q'>
  onRetry$: QRL<() => void>
}>(({ state, query, onRetry$ }) => {
  const noun = query.view === 'tracks' ? 'songs' : query.view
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
      {state.indexing && (
        <p class="source-browse-message" role="status">
          Jellyfin is building its search index.
        </p>
      )}
      {state.status === 'loading' ? (
        <span class="sr-only" role="status">
          Loading {noun}…
        </span>
      ) : state.total === 0 && !state.error && !state.indexing && !unavailable ? (
        <p class="source-browse-message">{query.q ? `No ${noun} match your search.` : `No ${noun} available.`}</p>
      ) : null}
    </>
  )
})
