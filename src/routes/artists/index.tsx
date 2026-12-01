import {
  $,
  component$,
  noSerialize,
  useComputed$,
  useContext,
  useSignal,
  useTask$,
  useVisibleTask$,
  type NoSerialize,
} from '@builder.io/qwik'

import type { ListItemStyle, Song } from '~/App'
import { BrowseRow, BROWSE_ROW_HEIGHT as ROW_HEIGHT } from '~/components/library/BrowseRow'
import { LibraryScopeNotice } from '~/components/library/LibraryScopeNotice'
import { SourceArtists } from '~/components/library/SourceArtists'
import { SoundBars } from '~/components/Shared/SoundBars'
import VirtualList from '~/components/Shared/VirtualList'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useBrowseHistory } from '~/hooks/useBrowseHistory'
import {
  aggregateItemAt,
  AGGREGATE_PAGE_SIZE,
  AggregatePager,
  type AlbumSummary,
  type ArtistSummary,
  LibraryPager,
  librarySongAt,
  loadTrackSelection,
  queryAlbums,
  queryArtists,
  type TrackQueryScope,
} from '~/services/library-client'
import { albumSummaryTrackQuery } from '~/services/library-destination'
import { resolveMusicScope } from '~/services/music-sources'
import { StoreActionsContext, StoreContext } from '../layout'

const LocalArtistBrowser = component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const artistPager = useSignal<NoSerialize<AggregatePager<ArtistSummary>>>()
  const albumPager = useSignal<NoSerialize<AggregatePager<AlbumSummary>>>()
  const trackPager = useSignal<NoSerialize<LibraryPager>>()
  const observedRefreshKey = useSignal(store.libraryCatalog.refreshKey)
  const direction = store.sorting === 'artist-desc' ? 'desc' : 'asc'

  useVisibleTask$(({ cleanup }) => {
    const artists = new AggregatePager(store.artistView.artists, queryArtists)
    const albums = new AggregatePager(store.artistView.albums, queryAlbums)
    const tracks = new LibraryPager(store.artistView.tracks)
    artistPager.value = noSerialize(artists)
    albumPager.value = noSerialize(albums)
    trackPager.value = noSerialize(tracks)
    void artists.reset({ direction, q: store.catalogSearch })

    cleanup(() => {
      artists.dispose()
      albums.dispose()
      tracks.dispose()
      artistPager.value = undefined
      albumPager.value = undefined
      trackPager.value = undefined
    })
  })

  useTask$(({ track }) => {
    const searchTerm = track(() => store.catalogSearch)
    const sorting = track(() => store.sorting)
    const nextDirection = sorting === 'artist-desc' ? 'desc' : 'asc'
    store.artistView.artistIdx = 0
    store.artistView.albumIdx = 0
    store.artistView.trackIdx = 0
    store.artistView.selectedArtistKey = ''
    store.artistView.selectedAlbumKey = ''
    albumPager.value?.clear()
    trackPager.value?.clear()
    void artistPager.value?.reset({ direction: nextDirection, q: searchTerm })
  })

  useTask$(({ track }) => {
    const artistIdx = track(() => store.artistView.artistIdx)
    const pageIndex = Math.floor(artistIdx / AGGREGATE_PAGE_SIZE)
    track(() => store.artistView.artists.pages[String(pageIndex)])
    const artist = aggregateItemAt(store.artistView.artists, artistIdx)
    if (!artist) {
      void artistPager.value?.ensureRange(artistIdx, artistIdx)
      return
    }
    const artistKey = JSON.stringify([artist.value])
    if (artistKey === store.artistView.selectedArtistKey) return

    store.artistView.selectedArtistKey = artistKey
    store.artistView.selectedAlbumKey = ''
    store.artistView.albumIdx = 0
    store.artistView.trackIdx = 0
    trackPager.value?.clear()
    void albumPager.value?.reset({ artist: artist.value, direction: 'asc', q: '' })
  })

  useTask$(({ track }) => {
    const albumIdx = track(() => store.artistView.albumIdx)
    const pageIndex = Math.floor(albumIdx / AGGREGATE_PAGE_SIZE)
    track(() => store.artistView.albums.pages[String(pageIndex)])
    const album = aggregateItemAt(store.artistView.albums, albumIdx)
    if (!album) {
      if (store.artistView.albums.total) void albumPager.value?.ensureRange(albumIdx, albumIdx)
      return
    }
    const albumKey = JSON.stringify([album.artistValue, album.isCompilation, album.value])
    if (albumKey === store.artistView.selectedAlbumKey) return

    store.artistView.selectedAlbumKey = albumKey
    store.artistView.trackIdx = 0
    const query = albumSummaryTrackQuery(album)
    if (query) void trackPager.value?.resetQuery(query)
    else trackPager.value?.clear()
  })

  useTask$(({ track }) => {
    const refreshKey = track(() => store.libraryCatalog.refreshKey)
    if (refreshKey === observedRefreshKey.value) return
    observedRefreshKey.value = refreshKey
    store.artistView.selectedArtistKey = ''
    store.artistView.selectedAlbumKey = ''
    albumPager.value?.clear()
    trackPager.value?.clear()
    void artistPager.value?.reload()
  })

  const playSelection = $(async (query: TrackQueryScope, song?: Song) => {
    store.bootstrap.libraryError = ''
    try {
      await storeActions.playSelection(
        $(async (signal: AbortSignal) => {
          const songs = await loadTrackSelection(query, { signal })
          const index = song ? songs.findIndex((item) => item.id === song.id) : 0
          const selected = songs[index]
          if (!selected) return
          return {
            songs,
            index,
            source: { kind: query.album ? 'album' : 'artist', label: query.album ? selected.album : selected.artist },
          }
        })
      )
    } catch {
      store.bootstrap.libraryError = 'Jukebox could not prepare that selection for playback.'
    }
  })

  const error = useComputed$(
    () => store.artistView.artists.error || store.artistView.albums.error || store.artistView.tracks.error
  )

  return (
    <section class="min-h-0 w-full flex flex-col flex-1 relative">
      {error.value && (
        <p class="absolute inset-x-4 top-10 z-10 border border-red-900 bg-gray-950 p-3 text-sm text-red-300">
          {error.value}
        </p>
      )}
      <div
        class="w-full text-sm grid grid-cols-[1fr_1fr_1fr] text-left items-center border-b border-gray-700"
        style={{ height: ROW_HEIGHT + 'px' }}
      >
        <span
          class="truncate h-full flex items-center justify-between px-2 relative"
          style={{ paddingRight: 'var(--scrollbar-width)' }}
        >
          Artists
        </span>
        <div
          class="border-l border-gray-700 truncate h-full flex items-center px-2"
          style={{ paddingRight: 'var(--scrollbar-width)' }}
        >
          Albums
        </div>
        <div
          class="border-l border-gray-700 truncate h-full flex items-center px-2"
          style={{ paddingRight: 'var(--scrollbar-width)' }}
        >
          Tracks
        </div>
      </div>

      <div class="min-h-0 flex-1 grid grid-cols-[1fr_1fr_1fr]">
        <div class="min-h-0">
          <VirtualList
            itemHeight={ROW_HEIGHT}
            numItems={store.artistView.artists.total}
            scrollToRow={store.artistView.artistIdx}
            onRangeChange={$((startIndex, endIndex) => artistPager.value?.ensureRange(startIndex, endIndex))}
            renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
              const artist = aggregateItemAt(store.artistView.artists, index)
              if (!artist) return <div class="bg-gray-900" style={{ ...style, height: `${ROW_HEIGHT}px` }} />
              const highlighted = store.artistView.artistIdx === index
              const isCursor = store.artistView.cursorCol === 0 && highlighted

              return (
                <BrowseRow
                  key={artist.value}
                  label={artist.name}
                  count={artist.trackCount}
                  selected={highlighted}
                  cursor={isCursor}
                  style={style}
                  onDblClick$={() => playSelection({ artist: artist.value, direction: 'asc', q: '', sort: 'default' })}
                  onClick$={() => {
                    store.artistView.artistIdx = index
                    store.artistView.cursorCol = 0
                  }}
                />
              )
            })}
          />
        </div>

        <div class="min-h-0 border-l border-gray-700">
          <VirtualList
            itemHeight={ROW_HEIGHT}
            numItems={store.artistView.albums.total}
            scrollToRow={store.artistView.albumIdx}
            onRangeChange={$((startIndex, endIndex) => albumPager.value?.ensureRange(startIndex, endIndex))}
            renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
              const album = aggregateItemAt(store.artistView.albums, index)
              if (!album) return <div class="bg-gray-900" style={{ ...style, height: `${ROW_HEIGHT}px` }} />
              const highlighted = store.artistView.albumIdx === index
              const isCursor = store.artistView.cursorCol === 1 && highlighted

              return (
                <BrowseRow
                  key={`${album.artistValue}\0${album.value}`}
                  label={album.name}
                  count={album.trackCount}
                  selected={highlighted}
                  cursor={isCursor}
                  style={style}
                  onDblClick$={() => {
                    const query = albumSummaryTrackQuery(album)
                    if (query) playSelection(query)
                  }}
                  onClick$={() => {
                    store.artistView.albumIdx = index
                    store.artistView.cursorCol = 1
                  }}
                />
              )
            })}
          />
        </div>

        <div class="min-h-0 border-l border-gray-700">
          <VirtualList
            itemHeight={ROW_HEIGHT}
            numItems={store.artistView.tracks.total}
            scrollToRow={store.artistView.trackIdx}
            onRangeChange={$((startIndex, endIndex) => trackPager.value?.ensureRange(startIndex, endIndex))}
            renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
              const song = librarySongAt(store.artistView.tracks, index)
              if (!song) return <div class="bg-gray-900" style={{ ...style, height: `${ROW_HEIGHT}px` }} />
              const highlighted = store.artistView.trackIdx === index
              const isCursor = store.artistView.cursorCol === 2 && highlighted
              const album = aggregateItemAt(store.artistView.albums, store.artistView.albumIdx)

              return (
                <BrowseRow
                  key={song.id}
                  label={song.title || '-'}
                  selected={highlighted}
                  cursor={isCursor}
                  style={style}
                  onDblClick$={() => {
                    const query = album && albumSummaryTrackQuery(album)
                    if (query) playSelection(query, song)
                  }}
                  onClick$={() => {
                    store.artistView.trackIdx = index
                    store.artistView.cursorCol = 2
                  }}
                >
                  <SoundBars show={store.playback.current?.id === song.id} />
                </BrowseRow>
              )
            })}
          />
        </div>
      </div>
    </section>
  )
})

export default component$(() => {
  const root = useBrowseHistory('/artists/')
  const store = useContext(StoreContext)
  const sources = useComputed$(() => resolveMusicScope(store.musicSources).sources)
  const grouped = useComputed$(() => sources.value.length > 1)
  return (
    <section class="desktop-page" ref={root}>
      <PageToolbar title="Artists">
        <button
          type="button"
          onClick$={() => (store.sorting = store.sorting === 'artist-desc' ? 'artist-asc' : 'artist-desc')}
        >
          {store.sorting === 'artist-desc' ? 'Sort A to Z' : 'Sort Z to A'}
        </button>
      </PageToolbar>
      <LibraryScopeNotice />
      {sources.value.length === 1 && sources.value[0].kind === 'local' ? (
        <LocalArtistBrowser />
      ) : (
        <div class={grouped.value ? 'source-browse-sections' : 'source-browse-full'}>
          {sources.value.map((source) => (
            <SourceArtists source={source} preview={grouped.value} key={source.id} />
          ))}
        </div>
      )}
    </section>
  )
})
