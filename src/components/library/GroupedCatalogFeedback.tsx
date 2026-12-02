import { component$, type QRL } from '@builder.io/qwik'

export const GroupedCatalogFeedback = component$<{
  error: string
  pending: boolean
  indexing?: boolean
  unavailable?: boolean
  count: number
  noun: 'songs' | 'albums' | 'artists'
  search: string
  onRetry$: QRL<() => void>
}>((props) => (
  <>
    {(props.error || props.unavailable) && (
      <div class="source-browse-message source-browse-error" role="status">
        <span>{props.error || 'Some Jellyfin libraries are unavailable.'}</span>
        <button type="button" class="page-utility-button" onClick$={props.onRetry$}>
          Retry
        </button>
      </div>
    )}
    {props.indexing && (
      <p class="source-browse-message" role="status">
        Jellyfin is building its search index.
      </p>
    )}
    {props.pending ? (
      <span class="sr-only" role="status">
        Loading {props.noun}…
      </span>
    ) : props.count === 0 && !props.error && !props.indexing && !props.unavailable ? (
      <p class="source-browse-message">
        {props.search ? `No ${props.noun} match your search.` : `No ${props.noun} available.`}
      </p>
    ) : null}
  </>
))
