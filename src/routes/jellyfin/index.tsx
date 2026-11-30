import {
  $,
  component$,
  noSerialize,
  useContext,
  useSignal,
  useStore,
  useVisibleTask$,
  type NoSerialize,
} from '@builder.io/qwik'
import { Link, useLocation, type DocumentHead } from '@builder.io/qwik-city'
import { AlbumCard, AlbumCardPlaceholder } from '~/components/library/AlbumCard'
import { AlbumGrid } from '~/components/library/AlbumGrid'
import { BrowseRow, BROWSE_ROW_HEIGHT } from '~/components/library/BrowseRow'
import { SONG_COLUMNS } from '~/components/library/columns'
import { SongRow } from '~/components/library/SongRow'
import { SongTable, SONG_ROW_HEIGHT } from '~/components/library/SongTable'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { loadJellyfinAlbum } from '~/jellyfin/playback'
import VirtualList from '~/components/Shared/VirtualList'
import {
  captureBrowseContext,
  applyBrowseSearch,
  JellyfinPageCache,
  jellyfinPageFetcher,
  jellyfinScopeKey,
  type JellyfinBrowseContext,
} from '~/jellyfin/browse'
import {
  AggregatePager,
  aggregateItemAt,
  AGGREGATE_PAGE_SIZE,
  type AggregateCatalogState,
} from '~/services/library-client'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { artistDestination } from '~/services/library-destination'
import {
  jellyfinError,
  jellyfinItemId,
  jellyfinLibraries,
  jellyfinQuery,
  jellyfinSong,
  jellyfinStatus,
  type JellyfinItem,
  type JellyfinLibrary,
  type JellyfinQuery,
} from '~/services/jellyfin'
import { StoreActionsContext, StoreContext } from '../layout'

const SONGS = ['title', 'artist', 'album', 'duration', 'queue'] as const
const ALBUM_SONGS = ['track', ...SONGS] as const

function emptyCatalog(): AggregateCatalogState<JellyfinItem> {
  return { error: '', pages: {}, revision: 0, status: 'loading', total: 0 }
}

export default component$(() => {
  const actions = useContext(StoreActionsContext)
  const store = useContext(StoreContext)
  const location = useLocation()
  const state = useStore({
    roots: [] as JellyfinLibrary[],
    library: '',
    kind: 'albums' as JellyfinItem['kind'],
    search: '',
    album: '',
    artist: '',
    albumName: '',
    artistName: '',
    scrollTop: 0,
    restoreTop: 0,
    history: [] as JellyfinBrowseContext[],
    viewKey: '',
    loading: true,
    refreshing: false,
    connected: false,
    error: '',
    playbackError: '',
    pendingAlbum: '',
  })
  const catalog = useStore(emptyCatalog())
  const pager = useSignal<NoSerialize<AggregatePager<JellyfinItem>>>()
  const pages = useSignal<NoSerialize<JellyfinPageCache>>()
  const visibleRange = useSignal({ start: 0, end: 0 })
  const generation = useSignal(0)
  const playbackGeneration = useSignal(0)
  const queryPlaybackPage = $((query: JellyfinQuery) => pages.value?.load(query) ?? jellyfinQuery(query))
  const load = $(async (discover = false, refresh = false) => {
    const request = ++generation.value
    const cache = (pages.value ??= noSerialize(new JellyfinPageCache(jellyfinQuery)))!
    const keepVisible = refresh && !state.loading && catalog.total > 0
    if (refresh) cache.clear()
    const cached = !discover && state.library ? cache.snapshot(state, request) : undefined
    state.loading = !keepVisible && !cached
    state.refreshing = refresh
    state.error = ''
    const previousPager = pager.value
    previousPager?.dispose()
    pager.value = undefined
    try {
      if (discover || !state.library) {
        const status = await jellyfinStatus()
        if (request !== generation.value) return
        state.connected = status.connected
        if (!status.connected) {
          state.roots = []
          state.library = ''
          cache.clear()
          Object.assign(catalog, emptyCatalog())
          return
        }
        const roots = await jellyfinLibraries()
        if (request !== generation.value) return
        state.roots = roots
        state.library = roots.find((root) => root.id === state.library)?.id || roots[0]?.id || ''
      }
      if (!state.library) {
        Object.assign(catalog, emptyCatalog())
        return
      }
      const key = jellyfinScopeKey(state)
      const query = { direction: 'asc', q: state.search } as const
      const fetch = jellyfinPageFetcher(state, request, (request) => cache.load(request))
      const controller = new AggregatePager(catalog, fetch)
      if (keepVisible && state.viewKey === key) {
        const next = emptyCatalog()
        const refreshPager = new AggregatePager(next, fetch)
        await refreshPager.reset(query)
        if (request !== generation.value) return
        if (next.total > 0) {
          const start = Math.min(visibleRange.value.start, next.total - 1)
          const end = Math.min(visibleRange.value.end, next.total - 1)
          await refreshPager.ensureRange(start, end)
        }
        if (request !== generation.value) return
        if (next.error) throw new Error(next.error)
        controller.restore(query, next)
      } else if (cached) {
        controller.restore(query, cached)
      } else {
        state.loading = true
        await controller.reset(query)
      }
      if (request !== generation.value) return
      state.viewKey = key
      pager.value = noSerialize(controller)
      if (catalog.error) throw new Error(catalog.error)
    } catch (error) {
      if (request !== generation.value) return
      state.error = jellyfinError(error)
      const status = await jellyfinStatus().catch(() => undefined)
      if (request !== generation.value) return
      if (status?.connected === false) {
        state.connected = false
        cache.clear()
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
  useVisibleTask$(async ({ cleanup, track }) => {
    const url = track(() => location.url.href)
    const params = new URL(url).searchParams
    Object.assign(state, {
      search: params.has('search') ? params.get('search') || '' : store.searchTerm,
      kind: params.get('view') === 'artists' ? 'artists' : 'albums',
      artist: '',
      album: '',
      artistName: '',
      albumName: '',
      scrollTop: 0,
      restoreTop: 0,
      history: [],
    })
    store.searchTerm = state.search
    cleanup(() => {
      generation.value++
      playbackGeneration.value++
      pager.value?.dispose()
      pages.value?.clear()
    })
    await load(true)
  })
  useVisibleTask$(({ cleanup, track }) => {
    const search = track(() => store.searchTerm)
    if (search === state.search) return
    const timeout = setTimeout(() => {
      if (store.searchTerm !== search) return
      if (applyBrowseSearch(state, search)) void load()
    }, 120)
    cleanup(() => clearTimeout(timeout))
  })
  const browse = $(async (kind: JellyfinItem['kind']) => {
    if (
      kind === state.kind &&
      !state.album &&
      !state.artist &&
      !state.error &&
      state.viewKey === jellyfinScopeKey({ ...state, search: store.searchTerm })
    )
      return
    Object.assign(state, {
      kind,
      album: '',
      artist: '',
      albumName: '',
      artistName: '',
      search: store.searchTerm,
      scrollTop: 0,
      restoreTop: 0,
      history: [],
    })
    await load()
  })
  const open = $(async (item: JellyfinItem, index: number) => {
    if (item.kind === 'tracks') {
      const request = ++playbackGeneration.value
      state.pendingAlbum = ''
      state.playbackError = ''
      try {
        if (state.album) {
          const albumName = state.albumName
          const songs = await loadJellyfinAlbum(
            state.library,
            state.album,
            aggregateItemAt(catalog, index)?.artwork || '',
            queryPlaybackPage,
            () => playbackGeneration.value !== request
          )
          if (request !== playbackGeneration.value) return
          const selected = songs.findIndex((song) => song.id === item.id)
          if (selected < 0) throw new Error('This song is no longer in the album. Refresh the album.')
          await actions.playTracks(songs, selected, { kind: 'album', label: albumName })
          return
        }
        await actions.playTracks(
          (catalog.pages[String(Math.floor(index / AGGREGATE_PAGE_SIZE))] || []).map((song) => jellyfinSong(song)),
          index % AGGREGATE_PAGE_SIZE
        )
      } catch (error) {
        if (request === playbackGeneration.value) state.playbackError = jellyfinError(error)
      }
      return
    }
    state.history.push(captureBrowseContext(state))
    state.scrollTop = 0
    state.restoreTop = 0
    state.search = ''
    store.searchTerm = ''
    if (item.kind === 'albums') {
      state.album = jellyfinItemId(item.id)
      state.albumName = item.name
      state.kind = 'tracks'
    } else {
      state.artist = jellyfinItemId(item.id)
      state.artistName = item.name
      state.kind = 'albums'
    }
    await load()
  })
  const playAlbum = $(async (item: JellyfinItem) => {
    const request = ++playbackGeneration.value
    const library = state.library
    state.pendingAlbum = item.id
    state.playbackError = ''
    try {
      const songs = await loadJellyfinAlbum(
        library,
        jellyfinItemId(item.id),
        item.artwork || '',
        queryPlaybackPage,
        () => playbackGeneration.value !== request
      )
      if (request !== playbackGeneration.value) return
      if (!songs.length) throw new Error('This album has no playable songs.')
      await actions.playTracks(songs, 0, { kind: 'album', label: item.name })
    } catch (error) {
      if (request === playbackGeneration.value) state.playbackError = jellyfinError(error)
    } finally {
      if (request === playbackGeneration.value) state.pendingAlbum = ''
    }
  })
  const rememberScroll = $((top: number) => {
    state.scrollTop = top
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
    !state.loading && state.connected && catalog.total > 0 && state.viewKey === jellyfinScopeKey(state)
  const trackColumns = state.album ? ALBUM_SONGS : SONGS

  return (
    <section class="desktop-page jellyfin-workspace" aria-labelledby="jellyfin-title">
      <PageToolbar title="Jellyfin" id="jellyfin-title">
        {state.connected && (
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
          href="/settings/library/"
          aria-label="Jellyfin connection settings"
          title="Connection settings"
        >
          <NavigationIcon name="settings" />
        </Link>
      </PageToolbar>
      {((state.connected && state.roots.length > 0) || (state.loading && !state.viewKey)) && (
        <div class="jellyfin-tools">
          <div class="jellyfin-browse-tools">
            <nav class="jellyfin-tabs" aria-label="Browse Jellyfin music">
              {(['albums', 'artists', 'tracks'] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  disabled={!state.library}
                  aria-pressed={state.kind === kind && !state.album && !state.artist}
                  onClick$={() => browse(kind)}
                >
                  {kind === 'tracks' ? 'Songs' : kind === 'albums' ? 'Albums' : 'Artists'}
                </button>
              ))}
            </nav>
            {state.roots.length > 1 ? (
              <select
                aria-label="Music library"
                value={state.library}
                onChange$={async (_, input) => {
                  state.library = input.value
                  await browse('albums')
                }}
              >
                {state.roots.map((root) => (
                  <option key={root.id} value={root.id}>
                    {root.name}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
        </div>
      )}
      <div class="jellyfin-content" aria-busy={state.loading}>
        {state.playbackError && (
          <p class="jellyfin-feedback" role="alert">
            {state.playbackError}
          </p>
        )}
        {(state.albumName || state.artistName) && (
          <header class="jellyfin-context">
            <button
              class="jellyfin-back"
              type="button"
              onClick$={async () => {
                const previous = state.history.pop()
                if (!previous) return
                Object.assign(state, previous, { restoreTop: previous.scrollTop })
                store.searchTerm = previous.search
                await load()
              }}
              aria-label={state.album ? 'Back to albums' : 'Back to artists'}
            >
              <svg
                aria-hidden="true"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
              >
                <path d="m14 6-6 6 6 6" />
              </svg>
            </button>
            <div>
              <h2>{state.albumName || state.artistName}</h2>
              {state.albumName && state.artistName && <p>{state.artistName}</p>}
            </div>
          </header>
        )}
        {state.loading && (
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
        {!state.loading &&
          state.error &&
          (!state.connected || !catalog.total || state.viewKey !== jellyfinScopeKey(state)) && (
            <div class="jellyfin-empty" role="alert">
              <h2>Couldn’t load your music</h2>
              <p>{state.error}</p>
              <div class="jellyfin-empty-actions">
                {state.connected ? (
                  <button class="jellyfin-action" type="button" onClick$={() => load(true)}>
                    Try again
                  </button>
                ) : (
                  <Link class="jellyfin-action" href="/settings/library/">
                    Sign in
                  </Link>
                )}
                <Link href="/settings/library/">Connection settings</Link>
              </div>
            </div>
          )}
        {!state.loading && !state.error && !state.connected && (
          <div class="jellyfin-empty">
            <NavigationIcon name="album" />
            <h2>Your server music, in Jukebox</h2>
            <p>Sign in to browse albums, artists and songs from your Jellyfin music libraries.</p>
            <Link class="jellyfin-action" href="/settings/library/">
              Connect Jellyfin
            </Link>
          </div>
        )}
        {!state.loading && !state.error && state.connected && !state.roots.length && (
          <div class="jellyfin-empty">
            <h2>No music libraries available</h2>
            <p>Check that this Jellyfin account has access to a music library.</p>
            <button class="jellyfin-action" type="button" onClick$={() => load(true)}>
              Refresh libraries
            </button>
          </div>
        )}
        {!state.loading && !state.error && state.library && catalog.total === 0 && (
          <div class="jellyfin-empty">
            <h2>{state.search ? 'No matching music' : 'No music here yet'}</h2>
            <p>
              {state.search
                ? 'Try a different album, artist or song name.'
                : 'Try another view or check this library in Jellyfin.'}
            </p>
            {state.search && (
              <button
                class="jellyfin-action"
                type="button"
                onClick$={async () => {
                  state.search = ''
                  store.searchTerm = ''
                  state.scrollTop = 0
                  state.restoreTop = 0
                  await load()
                }}
              >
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
                  const artist = artistDestination(album.artist)
                  return (
                    <AlbumCard
                      key={album.id}
                      title={album.name}
                      artist={album.artist}
                      artwork={album.artwork}
                      year={album.year?.toString()}
                      priority={priority}
                      busy={state.pendingAlbum === album.id}
                      artistDestination={artist && { ...artist, source: 'jellyfin' }}
                      onOpen$={$(() => open(album, index))}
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
                    if (!artist) return <div style={style} />
                    return (
                      <BrowseRow
                        key={artist.id}
                        style={style}
                        label={artist.name}
                        ariaLabel={`Open artist ${artist.name}`}
                        onClick$={() => open(artist, index)}
                      />
                    )
                  })}
                />
              </div>
            ) : (
              <div class="jellyfin-songs" data-album={state.album ? 'true' : undefined}>
                <SongTable
                  key={state.viewKey}
                  label={state.album ? `${state.albumName} tracks` : 'Jellyfin songs'}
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
                        onPlay$={$(() => open(item, index))}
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
      {state.connected && !state.error && catalog.total > 0 && (
        <footer class="jellyfin-count">
          <span>
            {catalog.total.toLocaleString()} {state.kind === 'tracks' ? 'songs' : state.kind}
          </span>
        </footer>
      )}
    </section>
  )
})
export const head: DocumentHead = { title: 'Jellyfin · Jukebox' }
