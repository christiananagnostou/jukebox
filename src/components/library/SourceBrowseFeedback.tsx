import { component$, type QRL } from '@builder.io/qwik'

export const SourceBrowseFeedback = component$<{
  noun: 'songs' | 'albums' | 'artists'
  search: string
  status: 'loading' | 'refreshing' | 'ready' | 'error'
  total: number
  error: string
  onRetry$: QRL<() => void>
}>((props) => {
  if (props.status === 'error') {
    return (
      <div class="source-browse-message" role="status">
        <p>{props.error}</p>
        <button type="button" class="page-utility-button" onClick$={props.onRetry$}>
          Retry
        </button>
      </div>
    )
  }
  if (props.status === 'loading') {
    return (
      <p class="source-browse-message" role="status">
        Loading {props.noun}…
      </p>
    )
  }
  if (!props.total && props.status === 'ready') {
    return (
      <p class="source-browse-message" role="status">
        {props.search ? `No ${props.noun} match your search.` : `No ${props.noun} here yet.`}
      </p>
    )
  }
})
