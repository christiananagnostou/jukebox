import { $, component$, useComputed$, useContext } from '@builder.io/qwik'
import { useNavigate } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import { BrowseRow, BROWSE_ROW_HEIGHT } from '~/components/library/BrowseRow'
import { CatalogFeedback } from '~/components/library/CatalogFeedback'
import { LibraryScopeNotice } from '~/components/library/LibraryScopeNotice'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import VirtualList from '~/components/Shared/VirtualList'
import { useCatalogCursor } from '~/hooks/useCatalogCursor'
import { combinedItemAt, useCombinedCatalog } from '~/hooks/useCombinedCatalog'
import { StoreContext } from '~/routes/layout'
import { queryJellyfinCatalog } from '~/services/catalog-browse'
import { queryArtists } from '~/services/library-client'
import {
  artistDestination,
  jellyfinDestination,
  libraryDestinationHref,
  type LibraryDestination,
} from '~/services/library-destination'
import type { MusicSource } from '~/services/music-sources'

interface CatalogArtist {
  name: string
  key: string
  source: MusicSource['kind']
  trackCount?: number
  destination?: LibraryDestination
}

export const CatalogArtists = component$(() => {
  const store = useContext(StoreContext)
  const navigate = useNavigate()
  const direction = useComputed$(() => (store.sorting === 'artist-desc' ? 'desc' : 'asc'))
  const { state, layout, sources, query, pending, indexing, errors, loadRange, refresh } =
    useCombinedCatalog<CatalogArtist>(
      $(async (source, request) => {
        if (source.kind === 'jellyfin') {
          return queryJellyfinCatalog(source, 'artists', request, (artist) => ({
            key: artist.id,
            name: artist.name,
            source: source.kind,
            destination: jellyfinDestination('artist', artist.id),
          }))
        }
        const page = await queryArtists(request)
        return {
          ...page,
          items: page.items.map((artist) => ({
            key: artist.value,
            name: artist.name,
            source: source.kind,
            trackCount: artist.trackCount,
            destination: artistDestination(artist.value),
          })),
        }
      }),
      direction,
      { noun: 'artists' }
    )
  const scope = useComputed$(() => JSON.stringify([query.value, sources.value.map(({ id }) => id)]))
  const total = useComputed$(() => layout.value.total)
  const { cursor } = useCatalogCursor(
    total,
    scope,
    $(async (index) => {
      const artist = combinedItemAt(layout.value, state, index)?.item
      if (artist?.destination) await navigate(libraryDestinationHref(artist.destination))
    }),
    loadRange
  )

  return (
    <section class="source-browse-full">
      <PageToolbar title="Artists">
        {sources.value.some((source) => source.kind === 'jellyfin') && (
          <button type="button" onClick$={() => Promise.all(sources.value.map((source) => refresh(source)))}>
            Refresh music
          </button>
        )}
      </PageToolbar>
      <LibraryScopeNotice />
      <CatalogFeedback
        errors={errors.value}
        state={state}
        onRetry$={refresh}
        pending={pending.value}
        indexing={indexing.value}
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
            const artist = combinedItemAt(layout.value, state, index)?.item
            if (!artist) return <div style={{ ...style, height: `${BROWSE_ROW_HEIGHT}px` }} />
            return (
              <BrowseRow
                key={artist.key}
                label={artist.destination ? artist.name : 'Unknown artist'}
                ariaLabel={`Open artist ${artist.name}`}
                count={artist.trackCount}
                source={artist.source}
                selected={cursor.value === index}
                cursor={cursor.value === index}
                style={style}
                href={artist.destination ? libraryDestinationHref(artist.destination) : undefined}
              />
            )
          })}
        />
      </div>
    </section>
  )
})
