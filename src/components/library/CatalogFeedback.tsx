import { component$, type QRL } from '@builder.io/qwik'

import type { AggregateCatalogState } from '~/services/library-client'
import type { MusicSource } from '~/services/music-sources'

export const CatalogFeedback = component$<{
  errors: MusicSource[]
  state: Record<string, Pick<AggregateCatalogState<unknown>, 'error'>>
  onRetry$: QRL<(source: MusicSource) => void>
  pending: boolean
  indexing: boolean
  count: number
  noun: 'songs' | 'albums' | 'artists'
  search: string
}>((props) => (
  <>
    {props.errors.map((source) => (
      <div key={source.id} class="source-browse-message source-browse-error" role="status">
        <span>
          {source.label}. {props.state[source.id]?.error}
        </span>
        <button type="button" class="page-utility-button" onClick$={() => props.onRetry$(source)}>
          Retry
        </button>
      </div>
    ))}
    {props.indexing && (
      <p class="source-browse-message" role="status">
        Jellyfin is building its search index.
      </p>
    )}
    {props.pending ? (
      <span class="sr-only" role="status">
        Loading {props.noun}…
      </span>
    ) : props.count === 0 && props.errors.length === 0 && !props.indexing ? (
      <p class="source-browse-message">
        {props.search ? `No ${props.noun} match your search.` : `No ${props.noun} available.`}
      </p>
    ) : null}
  </>
))
