import {
  $,
  component$,
  noSerialize,
  useComputed$,
  useContext,
  useSignal,
  useStore,
  useTask$,
  useVisibleTask$,
  type NoSerialize,
} from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'
import { convertFileSrc } from '@tauri-apps/api/core'

import type { LibraryCatalogState, ListItemStyle, Song } from '~/App'
import MetadataLink from '~/components/library/MetadataLink'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { SoundBars } from '~/components/Shared/SoundBars'
import VirtualList from '~/components/Shared/VirtualList'
import { MusicNote } from '~/components/svg/MusicNote'
import { useLibrarySearch } from '~/hooks/useLibrarySearch'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { captureCatalogContinuation } from '~/services/catalog-continuation'
import {
  LIBRARY_PAGE_SIZE,
  LibraryPager,
  libraryPlaybackAt,
  librarySongAt,
  queryTracks,
} from '~/services/library-client'
import {
  focusedCollectionQuery,
  libraryDestinationHref,
  libraryDestinationLabel,
  trackMetadataDestinations,
  type LocalLibraryDestination,
} from '~/services/library-destination'
import { LIBRARY_SEARCH_DELAY_MS } from '~/services/library-search'
import { LOCAL_SOURCE } from '~/services/music-sources'

import { CatalogAlbums } from './CatalogAlbums'
import { ArtistViewToggle, CollectionPlay, type ArtistView } from './CollectionControls'
import { MusicSourceIcon } from './MusicSourceIcon'

const TRACK_ROW_HEIGHT = 40

function collectionState(): LibraryCatalogState {
  return {
    error: '',
    loadedSongCount: 0,
    pages: {},
    refreshKey: 0,
    revision: 0,
    status: 'loading',
    total: 0,
  }
}

function trackPosition(song: Song): string {
  const track = song.trackNumber || '-'
  return song.side > 1 ? `${song.side}.${track}` : String(track)
}

interface FocusedCollectionViewProps {
  destination: LocalLibraryDestination
}

export default component$<FocusedCollectionViewProps>((props) => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const { term, setTerm } = useLibrarySearch()
  const catalog = useStore(collectionState())
  const pager = useSignal<NoSerialize<LibraryPager>>()
  const observedRefreshKey = useSignal(store.libraryCatalog.refreshKey)
  const actionError = useSignal('')
  const view = useSignal<ArtistView>('albums')
  const viewAlbums = useComputed$(() => props.destination.kind === 'artist' && view.value === 'albums')
  const headerSong = useComputed$(() => librarySongAt(catalog, 0))
  const label = useComputed$(() => libraryDestinationLabel(props.destination))
  const artistHref = useComputed$(() =>
    props.destination.artist ? libraryDestinationHref({ artist: props.destination.artist, kind: 'artist' }) : ''
  )
  const artworkSource = useComputed$(() =>
    props.destination.kind === 'album' && headerSong.value?.visualsPath
      ? convertFileSrc(headerSong.value.visualsPath)
      : ''
  )

  useVisibleTask$(({ cleanup }) => {
    const controller = new LibraryPager(catalog)
    pager.value = noSerialize(controller)
    void controller.resetQuery(focusedCollectionQuery(props.destination, term.value))

    cleanup(() => {
      controller.dispose()
      pager.value = undefined
    })
  })

  useTask$(({ track, cleanup }) => {
    const destination = track(() => props.destination)
    const search = track(() => term.value)
    actionError.value = ''
    const timeout = setTimeout(
      () => void pager.value?.resetQuery(focusedCollectionQuery(destination, search)),
      LIBRARY_SEARCH_DELAY_MS
    )
    cleanup(() => clearTimeout(timeout))
  })

  useTask$(({ track }) => {
    track(() => props.destination.artist)
    view.value = 'albums'
  })

  useTask$(({ track }) => {
    const refreshKey = track(() => store.libraryCatalog.refreshKey)
    if (refreshKey === observedRefreshKey.value) return
    observedRefreshKey.value = refreshKey
    void pager.value?.reload()
  })

  const playAt = $(async (index: number) => {
    actionError.value = ''
    const source = { kind: props.destination.kind, label: label.value }
    try {
      await storeActions.playSelection(
        $(async (signal: AbortSignal) => {
          await pager.value?.ensureRange(index, index)
          if (signal.aborted) return
          const playback = libraryPlaybackAt(catalog, index)
          if (!playback) {
            actionError.value = 'That track is not available in this collection.'
            return
          }
          const { playlist, playlistIndex } = playback
          const continuation =
            catalog.query &&
            captureCatalogContinuation(
              { kind: 'local', query: catalog.query, revision: catalog.revision },
              catalog.total,
              index - playlistIndex,
              playlist
            )
          return { songs: playlist, index: playlistIndex, source, continuation }
        })
      )
    } catch {
      actionError.value = `Jukebox could not play this ${props.destination.kind}.`
    }
  })

  const playCollection = $(async () => {
    const destination = props.destination
    const query = focusedCollectionQuery(destination)
    const source = { kind: destination.kind, label: libraryDestinationLabel(destination) }
    actionError.value = ''
    try {
      await storeActions.playSelection(
        $(async (signal: AbortSignal) => {
          const page = await queryTracks({ ...query, offset: 0, limit: LIBRARY_PAGE_SIZE })
          if (signal.aborted) return
          if (page.items.length === 0) throw new Error('This collection has no tracks.')
          return {
            songs: page.items,
            index: 0,
            source,
            continuation: captureCatalogContinuation(
              { kind: 'local', query, revision: page.revision },
              page.total,
              0,
              page.items
            ),
          }
        })
      )
    } catch {
      actionError.value = `Jukebox could not play this ${destination.kind}.`
    }
  })

  return (
    <section class="focused-collection" data-kind={props.destination.kind}>
      <PageToolbar title={label.value}>
        <div class="page-toolbar-strip">
          <Link href={props.destination.kind === 'album' ? '/albums/' : '/artists/'}>
            {props.destination.kind === 'album' ? 'All albums' : 'All artists'}
          </Link>
        </div>
      </PageToolbar>
      <header
        class="focused-collection-header"
        aria-label={props.destination.kind === 'album' ? 'Album details' : 'Artist details'}
      >
        {props.destination.kind === 'album' && (
          <div class="focused-collection-art" aria-hidden="true">
            {artworkSource.value ? (
              <img src={artworkSource.value} alt="" width={112} height={112} decoding="async" />
            ) : (
              <MusicNote width="34%" height="34%" />
            )}
          </div>
        )}

        <div class="focused-collection-heading">
          <nav class="focused-collection-trail" aria-label="Library location">
            <Link href={props.destination.kind === 'album' ? '/albums/' : '/artists/'}>
              {props.destination.kind === 'album' ? 'Albums' : 'Artists'}
            </Link>
            <span aria-hidden="true">/</span>
            {props.destination.kind === 'album' ? (
              <>
                {artistHref.value ? (
                  <Link href={artistHref.value}>{props.destination.artist}</Link>
                ) : (
                  <span>Various Artists</span>
                )}
                <span aria-hidden="true">/</span>
                <span aria-current="page">{props.destination.album}</span>
              </>
            ) : (
              <span aria-current="page">{props.destination.artist}</span>
            )}
          </nav>

          {props.destination.kind === 'album' &&
            (artistHref.value ? (
              <Link class="focused-collection-artist" href={artistHref.value}>
                {props.destination.artist}
              </Link>
            ) : (
              <span class="focused-collection-artist">Various Artists</span>
            ))}
          <p class="focused-collection-count" aria-live="polite">
            {catalog.status === 'loading' && !catalog.total
              ? 'Loading tracks…'
              : `${catalog.total.toLocaleString()} ${catalog.total === 1 ? 'track' : 'tracks'}`}
            <MusicSourceIcon kind="local" />
          </p>
        </div>
        <div class="collection-actions">
          {props.destination.kind === 'artist' && (
            <ArtistViewToggle view={view.value} onView$={$((kind) => (view.value = kind))} />
          )}
          <CollectionPlay
            label={props.destination.kind === 'album' ? 'Play album' : 'Play all tracks'}
            disabled={!catalog.total && !term.value}
            onPlay$={playCollection}
          />
        </div>
      </header>

      {(catalog.error || actionError.value) && (
        <div class="focused-collection-notice" role="alert">
          <p>{catalog.error || actionError.value}</p>
          <Link href="/settings/library/">Open Library settings</Link>
        </div>
      )}

      {viewAlbums.value ? (
        <CatalogAlbums source={LOCAL_SOURCE} artist={props.destination.artist} search={term.value.trim()} />
      ) : (
        <>
          <div class="focused-collection-columns" aria-hidden="true">
            <span>#</span>
            <span>Title</span>
            <span>Album</span>
            <span>Duration</span>
          </div>

          <div class="focused-collection-tracks">
            {catalog.status === 'ready' && catalog.total === 0 ? (
              <div class="focused-collection-empty">
                {term.value ? (
                  <>
                    <p>No songs match your search.</p>
                    <button type="button" onClick$={() => setTerm('')}>
                      Clear search
                    </button>
                  </>
                ) : (
                  <>
                    <p>No available tracks remain in this {props.destination.kind}.</p>
                    <Link href="/settings/library/">Review library folders</Link>
                  </>
                )}
              </div>
            ) : (
              <VirtualList
                numItems={catalog.total}
                itemHeight={TRACK_ROW_HEIGHT}
                onRangeChange={$((startIndex, endIndex) => pager.value?.ensureRange(startIndex, endIndex))}
                renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
                  const song = librarySongAt(catalog, index)
                  if (!song) {
                    return (
                      <div class="focused-track-row focused-track-row-loading" style={{ ...style, height: '40px' }} />
                    )
                  }
                  const albumDestination = trackMetadataDestinations(song).album
                  return (
                    <div
                      class={`focused-track-row ${store.playback.current?.id === song.id ? 'focused-track-row-playing' : ''}`}
                      style={{ ...style, height: '40px' }}
                      aria-current={store.playback.current?.id === song.id ? 'true' : undefined}
                    >
                      <span class="focused-track-number">{trackPosition(song)}</span>
                      <button
                        type="button"
                        class="focused-track-play"
                        onClick$={() => playAt(index)}
                        aria-label={`Play ${song.title} by ${song.artist || 'Unknown artist'}`}
                      >
                        <SoundBars show={store.playback.current?.id === song.id} />
                        <span class="truncate">{song.title || '-'}</span>
                      </button>
                      {albumDestination ? (
                        <MetadataLink
                          destination={albumDestination}
                          class="focused-track-album"
                          title={`Open ${song.album}`}
                        >
                          {song.album}
                        </MetadataLink>
                      ) : (
                        <span class="focused-track-album" title={song.album}>
                          {song.album || '-'}
                        </span>
                      )}
                      <span class="focused-track-duration">{song.duration || '-'}</span>
                    </div>
                  )
                })}
              />
            )}
          </div>
          <p class="sr-only">Tracks load in bounded pages and activate with Enter or Space on their Play button.</p>
        </>
      )}
    </section>
  )
})
