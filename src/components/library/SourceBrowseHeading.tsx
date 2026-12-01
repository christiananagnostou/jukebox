import { component$, useContext, type QRL } from '@builder.io/qwik'

import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { StoreActionsContext } from '~/routes/layout'
import type { MusicSource } from '~/services/music-sources'

export const SourceBrowseHeading = component$<{
  source: MusicSource
  hasMore: boolean
  onRefresh$?: QRL<() => void>
  refreshing?: boolean
}>((props) => {
  const actions = useContext(StoreActionsContext)
  return (
    <div class="source-browse-heading">
      <NavigationIcon name={props.source.kind === 'jellyfin' ? 'jellyfin' : 'folder'} />
      <h2>{props.source.label}</h2>
      <div class="source-browse-actions">
        {props.hasMore && (
          <button
            type="button"
            class="page-utility-button"
            onClick$={() => actions.selectMusicScope({ kind: 'selected', sourceIds: [props.source.id] })}
          >
            Browse all<span class="sr-only"> from {props.source.label}</span>
          </button>
        )}
        {props.onRefresh$ && (
          <button type="button" class="page-utility-button" disabled={props.refreshing} onClick$={props.onRefresh$}>
            {props.refreshing ? 'Refreshing…' : 'Refresh'}
            <span class="sr-only"> {props.source.label}</span>
          </button>
        )}
      </div>
    </div>
  )
})
