import { $, component$, useComputed$, useContext } from '@builder.io/qwik'

import type { ListItemStyle } from '~/App'
import { BrowseRow, BROWSE_ROW_HEIGHT } from '~/components/library/BrowseRow'
import { SourceBrowseFeedback } from '~/components/library/SourceBrowseFeedback'
import { SourceBrowseHeading } from '~/components/library/SourceBrowseHeading'
import VirtualList from '~/components/Shared/VirtualList'
import { useSourceCatalog } from '~/hooks/useSourceCatalog'
import { StoreContext } from '~/routes/layout'
import { queryJellyfinCatalog } from '~/services/catalog-browse'
import { aggregateItemAt, queryArtists } from '~/services/library-client'
import {
  artistDestination,
  jellyfinDestination,
  libraryDestinationHref,
  type LibraryDestination,
} from '~/services/library-destination'
import type { MusicSource } from '~/services/music-sources'

interface ArtistEntry {
  name: string
  key: string
  trackCount?: number
  destination?: LibraryDestination
}

export const SourceArtists = component$<{ source: MusicSource; preview: boolean }>((props) => {
  const store = useContext(StoreContext)
  const direction = useComputed$(() => (store.sorting === 'artist-desc' ? 'desc' : 'asc'))
  const { state, search, loadRange, refresh } = useSourceCatalog<ArtistEntry, MusicSource>(
    props,
    $(async (source, query) => {
      if (source.kind === 'jellyfin') {
        return queryJellyfinCatalog(source, 'artists', query, (artist) => ({
          key: artist.id,
          name: artist.name,
          destination: jellyfinDestination('artist', artist.id),
        }))
      }
      const page = await queryArtists(query)
      return {
        ...page,
        items: page.items.map((artist) => ({
          key: artist.value,
          name: artist.name,
          trackCount: artist.trackCount,
          destination: artistDestination(artist.value),
        })),
      }
    }),
    direction
  )
  const previewCount = Math.min(6, state.total)

  const renderItem = component$(({ index, style }: { index: number; style?: ListItemStyle }) => {
    const artist = aggregateItemAt(state, index)
    if (!artist) return <div style={{ ...style, height: `${BROWSE_ROW_HEIGHT}px` }} />
    return (
      <BrowseRow
        key={artist.key}
        label={artist.name}
        ariaLabel={`Open artist ${artist.name}`}
        count={artist.trackCount}
        style={style}
        href={artist.destination ? libraryDestinationHref(artist.destination) : undefined}
      />
    )
  })

  return (
    <section class={props.preview ? 'source-browse-preview' : 'source-browse-full'} aria-label={props.source.label}>
      {(props.preview || props.source.kind === 'jellyfin') && (
        <SourceBrowseHeading
          source={props.source}
          hasMore={props.preview && state.total > previewCount}
          onRefresh$={props.source.kind === 'jellyfin' ? refresh : undefined}
          refreshing={state.status === 'refreshing'}
        />
      )}
      <SourceBrowseFeedback
        noun="artists"
        search={search.value}
        status={state.status}
        total={state.total}
        error={state.error}
        onRetry$={refresh}
      />
      {state.total > 0 &&
        (props.preview ? (
          Array.from({ length: previewCount }, (_, index) => renderItem({ index }, String(index), 0))
        ) : (
          <div class="min-h-0 flex-1">
            <VirtualList
              numItems={state.total}
              itemHeight={BROWSE_ROW_HEIGHT}
              onRangeChange={loadRange}
              renderItem={renderItem}
            />
          </div>
        ))}
    </section>
  )
})
