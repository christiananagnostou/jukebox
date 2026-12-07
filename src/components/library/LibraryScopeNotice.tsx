import { component$, useContext } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { musicScope, resolveMusicScope } from '~/services/music-sources'

export const LibraryScopeNotice = component$(() => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const { sources, unavailableIds } = resolveMusicScope(store.musicSources)
  const discovery = store.musicSources.jellyfin
  if (discovery.state === 'checking') {
    return sources.length === 0 && !store.searchTerms.catalog?.trim() ? (
      <p class="source-browse-message" role="status">
        Connecting to Jellyfin…
      </p>
    ) : null
  }
  const inaccessible = unavailableIds.length > 0
  if (!inaccessible && !(musicScope(store.musicSources).kind === 'all' && discovery.state === 'unavailable')) {
    return null
  }

  return (
    <div class="source-browse-message" role="status">
      <p>
        {inaccessible
          ? 'A selected Jellyfin library is unavailable.'
          : discovery.state === 'unavailable'
            ? discovery.message
            : ''}
      </p>
      <Link class="page-utility-button" href="/settings/library/#jellyfin-heading">
        Jellyfin settings
      </Link>
      {inaccessible && (
        <button type="button" class="page-utility-button" onClick$={() => actions.selectMusicScope({ kind: 'all' })}>
          Browse all sources
        </button>
      )}
    </div>
  )
})
