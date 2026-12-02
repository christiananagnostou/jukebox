import { $, component$, useContext, useSignal, type QRL } from '@builder.io/qwik'
import { convertFileSrc } from '@tauri-apps/api/core'

import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useGroupedCatalog } from '~/hooks/useGroupedCatalog'
import { StoreActionsContext } from '~/routes/layout'
import type { GroupAlbum, GroupCollection } from '~/services/catalog-groups'
import { prepareGroupedPlayback } from '~/services/grouped-playback'
import { aggregateItemAt } from '~/services/library-client'
import type { GroupDestination } from '~/services/library-destination'
import { AlbumCard, AlbumCardPlaceholder } from './AlbumCard'
import { AlbumGrid } from './AlbumGrid'
import type { ArtistView } from './CollectionControls'
import { CopyChoices } from './CopyChoices'
import { GroupedCatalogFeedback } from './GroupedCatalogFeedback'
import { GroupedCollectionHeader } from './GroupedCollectionHeader'
import { LibraryScopeNotice } from './LibraryScopeNotice'

export const GroupedAlbums = component$<{ collection?: GroupCollection; onView$?: QRL<(view: ArtistView) => void> }>(
  (props) => {
    const actions = useContext(StoreActionsContext)
    const { state, sources, query, total, loadRange, refresh } = useGroupedCatalog({
      view: 'albums',
      searchSummary: true,
      get collection() {
        return props.collection
      },
    })
    const playbackError = useSignal('')
    const play = $(async (album: GroupAlbum, copyId?: string) => {
      const params = { ...query.value, collection: { kind: 'album' as const, id: album.id, copyId } }
      playbackError.value = ''
      try {
        await actions.playSelection(
          $((signal: AbortSignal) => prepareGroupedPlayback(params, { kind: 'album', label: album.name }, signal))
        )
      } catch {
        playbackError.value = 'Jukebox could not prepare this album.'
      }
    })

    return (
      <section
        class={props.collection ? 'focused-collection' : 'source-browse-full'}
        aria-label={props.collection ? 'Artist albums' : 'Music albums'}
      >
        {props.collection ? (
          <GroupedCollectionHeader
            collection={props.collection}
            heading={state.metadata?.collection}
            query={query.value}
            sources={sources.value}
            count={total.value}
            loading={state.status === 'loading'}
            onView$={props.onView$}
          />
        ) : (
          <>
            <PageToolbar title="Albums">
              {sources.value.some((source) => source.kind === 'jellyfin') && (
                <button type="button" onClick$={refresh}>
                  Refresh music
                </button>
              )}
            </PageToolbar>
            <LibraryScopeNotice />
          </>
        )}
        <GroupedCatalogFeedback
          error={state.error}
          onRetry$={refresh}
          pending={state.status === 'loading'}
          indexing={state.indexing}
          unavailable={state.metadata?.sourceUnavailable}
          count={total.value}
          noun="albums"
          search={query.value.q}
        />
        <AlbumGrid
          key={state.metadata?.query.q ?? ''}
          count={total.value || (state.status === 'loading' ? 12 : 0)}
          onRangeChange={loadRange}
          renderItem={component$(({ index, priority }) => {
            const album = aggregateItemAt(state, index)
            if (album?.kind !== 'albums') return <AlbumCardPlaceholder />
            const local = album.copies[0]?.sourceId === 'local'
            const copyId = query.value.collapse ? undefined : album.copies[0]?.id
            const destination: GroupDestination = { kind: 'album', group: album.id, copyId }
            const artist: GroupDestination | undefined = album.artistId
              ? { kind: 'artist', group: album.artistId }
              : undefined
            const sourceKind =
              !query.value.collapse || (!local && sources.value.length > 1) ? (local ? 'local' : 'jellyfin') : 'hidden'
            return (
              <AlbumCard
                key={`${copyId ?? album.id}:${album.name}`}
                title={album.name}
                artist={album.artist}
                artistDestination={artist}
                artwork={
                  album.cover
                    ? local && !album.cover.startsWith('http')
                      ? convertFileSrc(album.cover)
                      : album.cover
                    : undefined
                }
                year={album.year ? String(album.year) : undefined}
                albumDestination={destination}
                sourceKind={sourceKind}
                priority={priority}
                onPlay$={$(() => play(album, copyId))}
              >
                {album.copies.length > 1 && (
                  <span q:slot="copies">
                    <CopyChoices name={album.name} copies={album.copies} sources={sources.value} album={destination} />
                  </span>
                )}
              </AlbumCard>
            )
          })}
        />
        {playbackError.value && (
          <p class="source-browse-message" role="alert">
            {playbackError.value}
          </p>
        )}
      </section>
    )
  }
)
