import { $, component$ } from '@builder.io/qwik'
import { useNavigate } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import VirtualList from '~/components/Shared/VirtualList'
import { useCatalogCursor } from '~/hooks/useCatalogCursor'
import { useGroupedCatalog } from '~/hooks/useGroupedCatalog'
import { aggregateItemAt } from '~/services/library-client'
import { libraryDestinationHref } from '~/services/library-destination'
import { BrowseRow, BROWSE_ROW_HEIGHT } from './BrowseRow'
import { GroupedCatalogFeedback } from './GroupedCatalogFeedback'
import { LibraryScopeNotice } from './LibraryScopeNotice'

const artistHref = (group: string) => libraryDestinationHref({ kind: 'artist', group })

export const CatalogArtists = component$(() => {
  const navigate = useNavigate()
  const { state, sources, query, scope, total, loadRange, refresh } = useGroupedCatalog({
    view: 'artists',
    searchSummary: true,
  })
  const { cursor } = useCatalogCursor(
    total,
    scope,
    $(async (index) => {
      const item = aggregateItemAt(state, index)
      if (item?.kind === 'artists') await navigate(artistHref(item.id))
    }),
    loadRange
  )
  return (
    <section class="source-browse-full">
      <PageToolbar title="Artists">
        {sources.value.some((source) => source.kind === 'jellyfin') && (
          <button type="button" onClick$={refresh}>
            Refresh music
          </button>
        )}
      </PageToolbar>
      <LibraryScopeNotice />
      <GroupedCatalogFeedback
        error={state.error}
        onRetry$={refresh}
        pending={state.status === 'loading'}
        indexing={state.indexing}
        unavailable={state.metadata?.sourceUnavailable}
        count={total.value}
        noun="artists"
        search={query.value.q}
      />
      <div class="min-h-0 flex-1" role="region" aria-label="Music artists">
        <VirtualList
          numItems={total.value}
          itemHeight={BROWSE_ROW_HEIGHT}
          onRangeChange={loadRange}
          scrollToRow={cursor.value}
          renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
            const item = aggregateItemAt(state, index)
            if (item?.kind !== 'artists') return <div style={{ ...style, height: `${BROWSE_ROW_HEIGHT}px` }} />
            return (
              <BrowseRow
                key={item.id}
                label={item.name}
                ariaLabel={`Open artist ${item.name}`}
                count={item.trackCount}
                selected={cursor.value === index}
                cursor={cursor.value === index}
                style={style}
                href={artistHref(item.id)}
              />
            )
          })}
        />
      </div>
    </section>
  )
})
