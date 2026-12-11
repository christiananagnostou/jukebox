import { $, component$ } from '@builder.io/qwik'
import { useNavigate } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import VirtualList from '~/components/Shared/VirtualList'
import { useCatalogCursor } from '~/hooks/useCatalogCursor'
import { useGroupedCatalog } from '~/hooks/useGroupedCatalog'
import { aggregateItemAt } from '~/services/library-client'
import { libraryDestinationHref } from '~/services/library-destination'

import { ArtistRow, ARTIST_ROW_HEIGHT } from './ArtistRow'
import { catalogEmptyState, GroupedCatalogFeedback } from './GroupedCatalogFeedback'
import { LibraryScopeNotice } from './LibraryScopeNotice'

const artistHref = (group: string) => libraryDestinationHref({ kind: 'artist', group })

export const CatalogArtists = component$(() => {
  const navigate = useNavigate()
  const { state, query, scope, total, reportedCount, loadRange, refresh } = useGroupedCatalog({
    view: 'artists',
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
      <PageToolbar
        title="Artists"
        items={reportedCount.value !== undefined ? { count: reportedCount.value, unit: 'artist' } : undefined}
      />
      <LibraryScopeNotice />
      <GroupedCatalogFeedback state={state} query={query.value} onRetry$={refresh} />
      <div class="min-h-0 flex-1" role="region" aria-label="Music artists">
        <VirtualList
          numItems={total.value}
          itemHeight={ARTIST_ROW_HEIGHT}
          onRangeChange={loadRange}
          scrollToRow={cursor.value}
          renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
            const item = aggregateItemAt(state, index)
            if (item?.kind !== 'artists') return <div style={{ ...style, height: `${ARTIST_ROW_HEIGHT}px` }} />
            return (
              <ArtistRow
                key={item.id}
                label={item.name}
                count={item.trackCount}
                selected={cursor.value === index}
                style={style}
                href={artistHref(item.id)}
              />
            )
          })}
        >
          {reportedCount.value === 0 && catalogEmptyState(query.value)}
        </VirtualList>
      </div>
    </section>
  )
})
