import { $, component$, useComputed$, useContext, useSignal } from '@builder.io/qwik'

import { AlbumCard, AlbumCardPlaceholder } from '~/components/library/AlbumCard'
import { AlbumGrid } from '~/components/library/AlbumGrid'
import { CatalogFeedback } from '~/components/library/CatalogFeedback'
import { LibraryScopeNotice } from '~/components/library/LibraryScopeNotice'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { combinedItemAt, useCombinedCatalog } from '~/hooks/useCombinedCatalog'
import { loadJellyfinAlbum } from '~/jellyfin/playback'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { querySourceAlbums, type CatalogAlbum } from '~/services/catalog-albums'
import { jellyfinBrowseCache, jellyfinError, jellyfinItemId } from '~/services/jellyfin'
import { loadTrackSelection } from '~/services/library-client'
import type { MusicSource } from '~/services/music-sources'

export const CatalogAlbums = component$<{ source?: MusicSource; artist?: string; search?: string }>((props) => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const direction = useComputed$(() => (store.sorting.endsWith('-desc') ? 'desc' : 'asc'))
  const { state, layout, sources, query, pending, indexing, errors, loadRange, refresh } = useCombinedCatalog(
    $(querySourceAlbums),
    direction,
    {
      noun: 'albums',
      get source() {
        return props.source
      },
      get artist() {
        return props.artist
      },
      get search() {
        return props.search
      },
    }
  )
  const playbackError = useSignal('')

  const play = $(async (album: CatalogAlbum) => {
    playbackError.value = ''
    try {
      await actions.playSelection(
        $(async (signal: AbortSignal) => {
          if (album.kind === 'local') {
            if (!album.tracks) return undefined
            return {
              songs: await loadTrackSelection(album.tracks, { signal }),
              index: 0,
              source: { kind: 'album', label: album.title },
            }
          }
          const songs = await loadJellyfinAlbum(
            album.source.libraryId,
            jellyfinItemId(album.item.id),
            album.artwork || '',
            (query) => jellyfinBrowseCache.load({ ...query, sourceId: album.source.id }),
            () => signal.aborted
          )
          return {
            songs,
            index: 0,
            source: { kind: 'album', label: album.title, jellyfinCollectionId: album.id },
          }
        })
      )
    } catch (error) {
      playbackError.value = album.kind === 'jellyfin' ? jellyfinError(error) : 'Jukebox could not prepare this album.'
    }
  })

  return (
    <section class="source-browse-full" aria-label={props.source ? 'Artist albums' : 'Music albums'}>
      {!props.source && (
        <>
          <PageToolbar title="Albums">
            {sources.value.some((source) => source.kind === 'jellyfin') && (
              <button type="button" onClick$={() => Promise.all(sources.value.map((source) => refresh(source)))}>
                Refresh music
              </button>
            )}
          </PageToolbar>
          <LibraryScopeNotice />
        </>
      )}
      <CatalogFeedback
        errors={errors.value}
        state={state}
        onRetry$={refresh}
        pending={pending.value}
        indexing={indexing.value}
        count={layout.value.total}
        noun="albums"
        search={query.value.q}
      />
      <AlbumGrid
        count={layout.value.total || (pending.value ? 12 : 0)}
        onRangeChange={loadRange}
        renderItem={component$(({ index, priority }) => {
          const album = combinedItemAt(layout.value, state, index)?.item
          if (!album) return <AlbumCardPlaceholder />
          return (
            <AlbumCard
              key={album.id}
              title={album.title}
              artist={album.artist}
              credits={album.credits}
              artwork={album.artwork}
              year={album.year}
              albumDestination={album.destination}
              priority={priority}
              onPlay$={$(() => play(album))}
            />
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
})
