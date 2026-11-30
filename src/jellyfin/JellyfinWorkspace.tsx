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
import { Link, useLocation, useNavigate } from '@builder.io/qwik-city'
import { AlbumCard, AlbumCardPlaceholder } from '~/components/library/AlbumCard'
import { AlbumGrid } from '~/components/library/AlbumGrid'
import { ArtistCredits } from '~/components/library/ArtistCredits'
import { BrowseRow, BROWSE_ROW_HEIGHT } from '~/components/library/BrowseRow'
import { SONG_COLUMNS } from '~/components/library/columns'
import { SongRow } from '~/components/library/SongRow'
import { SongTable, SONG_ROW_HEIGHT } from '~/components/library/SongTable'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { MusicNote } from '~/components/svg/MusicNote'
import { useLibrarySearch } from '~/hooks/useLibrarySearch'
import { loadJellyfinAlbum } from '~/jellyfin/playback'
import VirtualList from '~/components/Shared/VirtualList'
import { applyBrowseSearch, jellyfinPageFetcher, jellyfinScopeKey } from '~/jellyfin/browse'
import {
  AggregatePager,
  aggregateItemAt,
  AGGREGATE_PAGE_SIZE,
  type AggregateCatalogState,
} from '~/services/library-client'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import {
  artistCredits,
  jellyfinBrowseHref,
  jellyfinDestination,
  libraryDestinationHref,
  libraryDestinationParameters,
  parseJellyfinDestination,
  type JellyfinDestination,
} from '~/services/library-destination'
import { LIBRARY_SEARCH_DELAY_MS, librarySearchScope } from '~/services/library-search'
import {
  jellyfinError,
  jellyfinItemId,
  jellyfinBrowseCache,
  jellyfinLibraries,
  jellyfinSong,
  jellyfinStatus,
  type JellyfinItem,
  type JellyfinQuery,
  parseJellyfinId,
} from '~/services/jellyfin'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { JellyfinWorkspaceContext } from './workspace'

const SONGS = ['title', 'artist', 'album', 'duration', 'queue'] as const
const ALBUM_SONGS = ['track', ...SONGS] as const
const DETAIL_LOADING_DELAY_MS = 200

function emptyCatalog(): AggregateCatalogState<JellyfinItem> {
  return { error: '', pages: {}, revision: 0, status: 'loading', total: 0 }
}

export default component$<{ collectionKind?: JellyfinDestination['kind'] }>((props) => {
  const actions = useContext(StoreActionsContext)
  const store = useContext(StoreContext)
  const location = useLocation()
  const navigate = useNavigate()
  const { scope, term, setTerm } = useLibrarySearch()
  const { connection } = useContext(JellyfinWorkspaceContext)
  const state = useStore({
    library: '',
    kind: 'albums' as JellyfinItem['kind'],
    search: '',
    album: '',
    artist: '',
    destination: undefined as JellyfinDestination | undefined,
    collection: undefined as JellyfinItem | undefined,
    scrollTop: 0,
    restoreTop: 0,
    viewKey: '',
    loading: true,
    refreshing: false,
    initialized: false,
    error: '',
    playbackError: '',
    pendingAlbum: '',
  })
  const catalog = useStore(emptyCatalog())
  const pager = useSignal<NoSerialize<AggregatePager<JellyfinItem>>>()
  const visibleRange = useSignal({ start: 0, end: 0 })
  const generation = useSignal(0)
  const playbackGeneration = useSignal(0)
  const detailLoading = useSignal(false)
  const queryPlaybackPage = $((query: JellyfinQuery) => jellyfinBrowseCache.load(query))
  const load = $(async (discover = false, refresh = false) => {
    const request = ++generation.value
    const cache = jellyfinBrowseCache
    const destination = state.destination
    const keepVisible = refresh && !state.loading && catalog.total > 0 && state.viewKey === jellyfinScopeKey(state)
    if (refresh) cache.clear()
    const known = destination ? (state.collection ?? cache.collection(destination)) : undefined
    const cached = !discover && state.library ? cache.snapshot(state, request) : undefined
    state.loading = !keepVisible && !(cached && (!destination || known))
    state.refreshing = refresh
    state.error = ''
    const previousPager = pager.value
    previousPager?.dispose()
    pager.value = undefined
    try {
      const checkRoots = !destination && (discover || !connection.checked)
      if (discover || checkRoots || !connection.connected || (destination && !state.collection)) {
        const status = await jellyfinStatus()
        if (request !== generation.value) return
        connection.connected = status.connected
        if (!status.connected) {
          connection.checked = false
          connection.roots = []
          connection.library = ''
          state.library = ''
          state.collection = undefined
          Object.assign(catalog, emptyCatalog())
          return
        }
        if (checkRoots) {
          const roots = await jellyfinLibraries()
          if (request !== generation.value) return
          connection.checked = true
          connection.roots = roots
          connection.library = roots.find((root) => root.id === connection.library)?.id || roots[0]?.id || ''
          state.library = connection.library
        }
      }
      if (!connection.connected || !state.library) {
        Object.assign(catalog, emptyCatalog())
        return
      }
      state.collection = known
      const key = jellyfinScopeKey(state)
      const query = { direction: 'asc', q: state.search } as const
      const fetch = jellyfinPageFetcher(state, request, (request) => cache.load(request))
      const rows = async () => {
        const snapshot = cached ?? (!refresh ? cache.snapshot(state, request) : undefined)
        if (snapshot) return snapshot
        const next = emptyCatalog()
        const loader = new AggregatePager(next, fetch)
        await loader.reset(query)
        if (keepVisible && request === generation.value && next.total > 0) {
          const start = Math.min(visibleRange.value.start, next.total - 1)
          const end = Math.min(visibleRange.value.end, next.total - 1)
          await loader.ensureRange(start, end)
        }
        if (next.error) throw new Error(next.error)
        return next
      }
      const [collection, snapshot] = await Promise.all([
        destination && (!known || refresh) ? cache.loadCollection(destination) : known,
        rows(),
      ])
      if (request !== generation.value) return
      const controller = new AggregatePager(catalog, fetch)
      controller.restore(query, snapshot)
      state.collection = collection
      state.viewKey = key
      pager.value = noSerialize(controller)
    } catch (error) {
      if (request !== generation.value) return
      state.error = jellyfinError(error)
      const status = await jellyfinStatus().catch(() => undefined)
      if (request !== generation.value) return
      if (status?.connected === false) {
        connection.checked = false
        connection.connected = false
        connection.roots = []
        connection.library = ''
        state.collection = undefined
        Object.assign(catalog, emptyCatalog())
      } else if (keepVisible && state.viewKey === jellyfinScopeKey(state)) {
        pager.value = previousPager
      }
    } finally {
      if (request === generation.value) {
        state.loading = false
        state.refreshing = false
      }
    }
  })
  useVisibleTask$(({ cleanup, track }) => {
    const pending = track(() => state.loading)
    const detail = track(() => props.collectionKind)
    detailLoading.value = false
    if (!pending || !detail) return
    const timer = setTimeout(() => (detailLoading.value = true), DETAIL_LOADING_DELAY_MS)
    cleanup(() => clearTimeout(timer))
  })
  useVisibleTask$(async ({ cleanup, track }) => {
    const url = new URL(track(() => location.url.href))
    const kind = track(() => props.collectionKind)
    const params = libraryDestinationParameters(url)
    const destination = kind ? parseJellyfinDestination(url, kind) : undefined
    const identity = parseJellyfinId(destination?.id)
    const view = params.get('view')
    const nextTab = view === 'artists' || view === 'tracks' || view === 'albums' ? view : connection.tab
    if (!kind) connection.tab = nextTab
    const key = librarySearchScope(url)?.key
    const search = key ? (store.searchTerms[key] ?? '') : ''
    const retainCollection = state.destination?.id === destination?.id
    Object.assign(state, {
      destination,
      collection: retainCollection ? state.collection : undefined,
      library: identity?.library || connection.library,
      album: kind === 'album' ? identity?.item || '' : '',
      artist: kind === 'artist' ? identity?.item || '' : '',
      kind: kind === 'album' ? 'tracks' : kind === 'artist' ? (view === 'tracks' ? 'tracks' : 'albums') : nextTab,
      search,
      initialized: false,
      scrollTop: 0,
      restoreTop: 0,
      error: '',
      playbackError: '',
      pendingAlbum: '',
    })
    cleanup(() => {
      generation.value++
      playbackGeneration.value++
      pager.value?.dispose()
    })
    if (kind && !destination) {
      state.initialized = true
      state.loading = false
      return
    }
    state.restoreTop = connection.scroll[jellyfinScopeKey(state)] ?? 0
    state.scrollTop = state.restoreTop
    await load()
    if (location.url.href === url.href) state.initialized = true
  })
  useVisibleTask$(({ cleanup, track }) => {
    const search = track(() => term.value)
    const initialized = track(() => state.initialized)
    if (!initialized || search === state.search || (props.collectionKind && !state.destination)) return
    const timeout = setTimeout(() => {
      if (term.value !== search) return
      if (applyBrowseSearch(state, search)) void load()
    }, LIBRARY_SEARCH_DELAY_MS)
    cleanup(() => clearTimeout(timeout))
  })
  const browse = $((kind: JellyfinItem['kind']) => {
    if (kind === state.kind) return
    const href = state.destination
      ? `${libraryDestinationHref(state.destination)}&view=${kind}`
      : jellyfinBrowseHref(kind)
    return navigate(href, { replaceState: true, scroll: false })
  })
  const playSong = $(async (item: JellyfinItem, index: number) => {
    const request = ++playbackGeneration.value
    state.pendingAlbum = ''
    state.playbackError = ''
    const { collection, album, library } = state
    try {
      if (album && collection) {
        await actions.playSelection(
          $(async (signal: AbortSignal) => {
            const cancelled = () => signal.aborted || playbackGeneration.value !== request
            const songs = await loadJellyfinAlbum(
              library,
              album,
              collection.artwork || '',
              queryPlaybackPage,
              cancelled
            )
            if (cancelled()) return
            const selected = songs.findIndex((song) => song.id === item.id)
            if (selected < 0) throw new Error('This song is no longer in the album. Refresh the album.')
            return {
              songs,
              index: selected,
              source: { kind: 'album', label: collection.name, jellyfinCollectionId: collection.id },
            }
          })
        )
      } else {
        await actions.playTracks(
          (catalog.pages[String(Math.floor(index / AGGREGATE_PAGE_SIZE))] || []).map((song) => jellyfinSong(song)),
          index % AGGREGATE_PAGE_SIZE,
          collection ? { kind: 'artist', label: collection.name, jellyfinCollectionId: collection.id } : undefined
        )
      }
    } catch (error) {
      if (request === playbackGeneration.value) state.playbackError = jellyfinError(error)
    }
  })
  const playAlbum = $(async (item: JellyfinItem) => {
    const request = ++playbackGeneration.value
    const library = state.library
    state.pendingAlbum = item.id
    state.playbackError = ''
    try {
      await actions.playSelection(
        $(async (signal: AbortSignal) => {
          const cancelled = () => signal.aborted || playbackGeneration.value !== request
          const songs = await loadJellyfinAlbum(
            library,
            jellyfinItemId(item.id),
            item.artwork || '',
            queryPlaybackPage,
            cancelled
          )
          if (cancelled()) return
          if (!songs.length) throw new Error('This album has no playable songs.')
          return { songs, index: 0, source: { kind: 'album', label: item.name, jellyfinCollectionId: item.id } }
        })
      )
    } catch (error) {
      if (request === playbackGeneration.value) state.playbackError = jellyfinError(error)
    } finally {
      if (request === playbackGeneration.value) state.pendingAlbum = ''
    }
  })
  const rememberScroll = $((top: number) => {
    state.scrollTop = top
    connection.scroll[state.viewKey] = top
  })
  const loadRange = $((start: number, end: number) => {
    visibleRange.value = { start, end }
    return pager.value?.ensureRange(start, end)
  })
  const queueSong = $(async (item: JellyfinItem) => {
    try {
      await actions.enqueueSong(jellyfinSong(item))
    } catch (error) {
      state.playbackError = jellyfinError(error)
    }
  })
  const showResults =
    !state.loading && connection.connected && catalog.total > 0 && state.viewKey === jellyfinScopeKey(state)
  const showLoading = state.loading && (!props.collectionKind || detailLoading.value)
  const trackColumns = state.album ? ALBUM_SONGS : SONGS
  const backHref = jellyfinBrowseHref(props.collectionKind === 'artist' ? 'artists' : 'albums')
  const invalidDestination = props.collectionKind && state.initialized && !state.destination
  const browseTabs =
    props.collectionKind === 'artist' ? (['albums', 'tracks'] as const) : (['albums', 'artists', 'tracks'] as const)

  useTask$(({ track }) => {
    const key = track(() => scope.value?.key)
    const kind = track(() => state.kind)
    const total = track(() => catalog.total)
    const hasResults = track(() => !state.loading && connection.connected && state.viewKey === jellyfinScopeKey(state))
    const noun = kind === 'tracks' ? 'song' : kind === 'albums' ? 'album' : 'artist'
    if (key)
      store.searchSummary = {
        key,
        text: hasResults ? `${total.toLocaleString()} ${noun}${total === 1 ? '' : 's'}` : '',
      }
  })

  return (
    <section class="desktop-page jellyfin-workspace" aria-labelledby="jellyfin-title">
      <PageToolbar
        title={
          state.collection?.name ||
          (props.collectionKind === 'album' ? 'Album' : props.collectionKind === 'artist' ? 'Artist' : 'Jellyfin')
        }
        id="jellyfin-title"
      >
        {state.destination && (
          <button type="button" onClick$={() => (window.history.length > 1 ? navigate(-1) : navigate(backHref))}>
            Back
          </button>
        )}
        {state.collection?.kind === 'albums' && (
          <button
            type="button"
            disabled={state.pendingAlbum === state.collection.id || (!catalog.total && !state.search)}
            onClick$={() => state.collection && playAlbum(state.collection)}
          >
            {state.pendingAlbum === state.collection.id ? 'Preparing…' : 'Play album'}
          </button>
        )}
        {connection.connected && !invalidDestination && (
          <button
            type="button"
            class="page-refresh-action"
            aria-label="Refresh music"
            onClick$={() => load(true, true)}
            disabled={state.loading || state.refreshing}
            aria-busy={state.refreshing}
          >
            {state.refreshing ? 'Refreshing…' : 'Refresh music'}
          </button>
        )}
        <Link
          class="jellyfin-icon-link"
          href="/settings/library/#jellyfin-heading"
          aria-label="Jellyfin connection settings"
          title="Connection settings"
        >
          <NavigationIcon name="settings" />
        </Link>
      </PageToolbar>
      {!invalidDestination &&
        props.collectionKind !== 'album' &&
        ((connection.connected && state.library) || (state.loading && !state.viewKey)) && (
          <div class="jellyfin-tools">
            <div class="jellyfin-browse-tools">
              <nav class="jellyfin-tabs" aria-label="Browse Jellyfin music">
                {browseTabs.map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    disabled={!state.library}
                    aria-pressed={state.kind === kind}
                    onClick$={() => browse(kind)}
                  >
                    {kind === 'tracks' ? 'Songs' : kind === 'albums' ? 'Albums' : 'Artists'}
                  </button>
                ))}
              </nav>
              {!props.collectionKind && connection.roots.length > 1 ? (
                <select
                  aria-label="Music library"
                  value={state.library}
                  onChange$={async (_, input) => {
                    state.library = input.value
                    connection.library = input.value
                    state.restoreTop = 0
                    state.scrollTop = 0
                    await load()
                  }}
                >
                  {connection.roots.map((root) => (
                    <option key={root.id} value={root.id}>
                      {root.name}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>
          </div>
        )}
      <div class="jellyfin-content" aria-busy={showLoading}>
        {state.playbackError && (
          <p class="jellyfin-feedback" role="alert">
            {state.playbackError}
          </p>
        )}
        {state.collection?.kind === 'albums' && (
          <header class="jellyfin-context" aria-label="Album details">
            <span class="jellyfin-detail-artwork" aria-hidden="true">
              <MusicNote width="32%" height="32%" />
              {state.collection.artwork && (
                <img
                  src={state.collection.artwork}
                  key={state.collection.artwork}
                  alt=""
                  width={64}
                  height={64}
                  decoding="async"
                  onError$={(_, image) => (image.hidden = true)}
                />
              )}
            </span>
            <div class="min-w-0">
              <ArtistCredits
                credits={artistCredits({
                  id: state.collection.id,
                  artist: state.collection.artist,
                  jellyfinArtists: state.collection.artists,
                })}
                class="jellyfin-detail-artist"
              />
              {state.collection.year && <p>{state.collection.year}</p>}
            </div>
          </header>
        )}
        {invalidDestination && (
          <div class="jellyfin-empty">
            <h2>This {props.collectionKind} link is incomplete</h2>
            <Link class="jellyfin-action" href={backHref}>
              Browse Jellyfin
            </Link>
          </div>
        )}
        {showLoading && (
          <>
            <span class="sr-only" role="status">
              Loading music…
            </span>
            {state.kind === 'albums' ? (
              <AlbumGrid count={12} renderItem={AlbumCardPlaceholder} />
            ) : (
              <div class="jellyfin-skeleton" aria-hidden="true">
                {Array.from({ length: 12 }, (_, index) => (
                  <div key={index}>
                    <span class="album-card-loading-line" />
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        {!invalidDestination &&
          !state.loading &&
          state.error &&
          (!connection.connected || !catalog.total || state.viewKey !== jellyfinScopeKey(state)) && (
            <div class="jellyfin-empty" role="alert">
              <h2>Couldn’t load your music</h2>
              <p>{state.error}</p>
              <div class="jellyfin-empty-actions">
                {connection.connected ? (
                  <button class="jellyfin-action" type="button" onClick$={() => load(true)}>
                    Try again
                  </button>
                ) : (
                  <Link class="jellyfin-action" href="/settings/library/">
                    Sign in
                  </Link>
                )}
                {state.destination && <Link href={backHref}>Browse Jellyfin</Link>}
                {!state.destination && <Link href="/settings/library/#jellyfin-heading">Connection settings</Link>}
              </div>
            </div>
          )}
        {!invalidDestination && !state.loading && !state.error && !connection.connected && (
          <div class="jellyfin-empty">
            <NavigationIcon name="album" />
            <h2>Your server music, in Jukebox</h2>
            <p>Sign in to browse albums, artists and songs from your Jellyfin music libraries.</p>
            <Link class="jellyfin-action" href="/settings/library/">
              Connect Jellyfin
            </Link>
          </div>
        )}
        {!invalidDestination &&
          !state.destination &&
          !state.loading &&
          !state.error &&
          connection.connected &&
          !connection.roots.length && (
            <div class="jellyfin-empty">
              <h2>No music libraries available</h2>
              <p>Check that this Jellyfin account has access to a music library.</p>
              <button class="jellyfin-action" type="button" onClick$={() => load(true)}>
                Refresh libraries
              </button>
            </div>
          )}
        {!invalidDestination &&
          !state.loading &&
          !state.error &&
          connection.connected &&
          state.library &&
          state.viewKey === jellyfinScopeKey(state) &&
          catalog.total === 0 && (
            <div class="jellyfin-empty">
              <h2>{state.search ? 'No matching music' : 'No music here yet'}</h2>
              <p>{state.search ? 'Try a different search.' : 'Check this collection in Jellyfin.'}</p>
              {state.search && (
                <button class="jellyfin-action" type="button" onClick$={() => setTerm('')}>
                  Clear search
                </button>
              )}
            </div>
          )}
        {showResults && (
          <div class="jellyfin-virtual-results">
            {state.kind === 'albums' ? (
              <AlbumGrid
                key={state.viewKey}
                count={catalog.total}
                initialScrollTop={state.restoreTop}
                onScrollPositionChange={rememberScroll}
                onRangeChange={loadRange}
                renderItem={component$(({ index, priority }) => {
                  const album = aggregateItemAt(catalog, index)
                  if (!album) return <AlbumCardPlaceholder />
                  return (
                    <AlbumCard
                      key={album.id}
                      title={album.name}
                      artist={album.artist}
                      credits={artistCredits({ id: album.id, artist: album.artist, jellyfinArtists: album.artists })}
                      artwork={album.artwork}
                      year={album.year?.toString()}
                      priority={priority}
                      busy={state.pendingAlbum === album.id}
                      albumDestination={jellyfinDestination('album', album.id)}
                      onPlay$={$(() => playAlbum(album))}
                    />
                  )
                })}
              />
            ) : state.kind === 'artists' ? (
              <div class="min-h-0 flex-1">
                <VirtualList
                  key={state.viewKey}
                  numItems={catalog.total}
                  itemHeight={BROWSE_ROW_HEIGHT}
                  initialScrollTop={state.restoreTop}
                  onScrollPositionChange={rememberScroll}
                  onRangeChange={loadRange}
                  renderItem={component$(({ index, style }) => {
                    const artist = aggregateItemAt(catalog, index)
                    const destination = jellyfinDestination('artist', artist?.id)
                    if (!artist || !destination) return <div style={style} />
                    return (
                      <BrowseRow
                        key={artist.id}
                        style={style}
                        label={artist.name}
                        ariaLabel={`Open artist ${artist.name}`}
                        href={libraryDestinationHref(destination)}
                      />
                    )
                  })}
                />
              </div>
            ) : (
              <div class="jellyfin-songs" data-album={state.album ? 'true' : undefined}>
                <SongTable
                  key={state.viewKey}
                  label={state.collection ? `${state.collection.name} tracks` : 'Jellyfin songs'}
                  count={catalog.total}
                  initialScrollTop={state.restoreTop}
                  onScrollPositionChange={rememberScroll}
                  onRangeChange={loadRange}
                  renderItem={component$(({ index, style }) => {
                    const item = aggregateItemAt(catalog, index)
                    if (!item) return <div style={{ ...style, height: `${SONG_ROW_HEIGHT}px` }} />
                    return (
                      <SongRow
                        key={item.id}
                        index={index}
                        style={style}
                        song={jellyfinSong(item)}
                        columns={trackColumns}
                        playing={store.playback.current?.id === item.id}
                        onPlay$={$(() => playSong(item, index))}
                        onQueue$={$(() => queueSong(item))}
                      />
                    )
                  })}
                  renderHeader={component$(() =>
                    trackColumns.map((column) =>
                      column === 'queue' ? (
                        <span key={column} role="columnheader" aria-label="Queue" />
                      ) : (
                        <span key={column} role="columnheader" class="songs-column-label">
                          {SONG_COLUMNS.find((candidate) => candidate.id === column)?.label}
                        </span>
                      )
                    )
                  )}
                />
              </div>
            )}
            {(catalog.error || state.error) && (
              <div class="jellyfin-scroll-error" role="alert">
                <span>{state.error || catalog.error}</span>
                <button
                  type="button"
                  onClick$={async () => {
                    const top = state.scrollTop
                    state.restoreTop = top
                    await load(true, true)
                  }}
                >
                  Try again
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  )
})
