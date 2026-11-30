import {
  $,
  component$,
  noSerialize,
  useContext,
  useSignal,
  useStore,
  useTask$,
  useVisibleTask$,
  type NoSerialize,
} from '@builder.io/qwik'
import { convertFileSrc } from '@tauri-apps/api/core'

import { AlbumCard, AlbumCardPlaceholder } from '~/components/library/AlbumCard'
import { AlbumGrid } from '~/components/library/AlbumGrid'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import {
  aggregateItemAt,
  AggregatePager,
  type AggregateCatalogState,
  type AlbumSummary,
  loadTrackSelection,
  queryAlbums,
} from '~/services/library-client'
import { albumSummaryDestination, albumSummaryTrackQuery, artistDestination } from '~/services/library-destination'
import { StoreActionsContext, StoreContext } from '../layout'

function aggregateState(): AggregateCatalogState<AlbumSummary> {
  return { error: '', pages: {}, revision: 0, status: 'loading', total: 0 }
}

export default component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const albums = useStore(aggregateState())
  const pager = useSignal<NoSerialize<AggregatePager<AlbumSummary>>>()
  const observedRefreshKey = useSignal(store.libraryCatalog.refreshKey)
  const direction = store.sorting.endsWith('-desc') ? 'desc' : 'asc'

  useVisibleTask$(({ cleanup }) => {
    const controller = new AggregatePager(albums, queryAlbums)
    pager.value = noSerialize(controller)
    void controller.reset({ direction, q: store.searchTerms.local ?? '' })

    cleanup(() => {
      controller.dispose()
      pager.value = undefined
    })
  })

  useTask$(({ cleanup, track }) => {
    const searchTerm = track(() => store.searchTerms.local ?? '')
    const sorting = track(() => store.sorting)
    const nextDirection = sorting.endsWith('-desc') ? 'desc' : 'asc'
    const timeout = setTimeout(() => void pager.value?.reset({ direction: nextDirection, q: searchTerm }), 120)
    cleanup(() => clearTimeout(timeout))
  })

  useTask$(({ track }) => {
    const refreshKey = track(() => store.libraryCatalog.refreshKey)
    if (refreshKey === observedRefreshKey.value) return
    observedRefreshKey.value = refreshKey
    void pager.value?.reload()
  })

  const playAlbum = $(async (album: AlbumSummary) => {
    const query = albumSummaryTrackQuery(album)
    if (!query) return
    store.bootstrap.libraryError = ''
    try {
      await storeActions.playSelection(
        $(async (signal: AbortSignal) => ({
          songs: await loadTrackSelection(query, { signal }),
          index: 0,
          source: { kind: 'album', label: album.name },
        }))
      )
    } catch {
      store.bootstrap.libraryError = 'Jukebox could not prepare that album for playback.'
    }
  })

  return (
    <section class="desktop-page">
      <PageToolbar title="Albums">
        <span class="tabular-nums">{albums.total.toLocaleString()} albums</span>
      </PageToolbar>
      {albums.error && (
        <p class="absolute inset-x-4 top-10 z-10 border border-red-900 bg-gray-950 p-3 text-sm text-red-300">
          {albums.error}
        </p>
      )}
      <AlbumGrid
        count={albums.total}
        onRangeChange={$((start, end) => pager.value?.ensureRange(start, end))}
        renderItem={component$(({ index, priority }) => {
          const album = aggregateItemAt(albums, index)
          if (!album) return <AlbumCardPlaceholder />
          return (
            <AlbumCard
              key={`${album.artistValue}\0${album.value}`}
              title={album.name}
              artist={album.artist}
              artwork={album.visualsPath ? convertFileSrc(album.visualsPath) : undefined}
              year={album.date}
              trackCount={album.trackCount}
              priority={priority}
              albumDestination={albumSummaryDestination(album)}
              artistDestination={album.isCompilation ? undefined : artistDestination(album.artistValue)}
              onPlay$={$(() => playAlbum(album))}
            />
          )
        })}
      />
    </section>
  )
})
