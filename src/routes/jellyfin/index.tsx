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
import type { ListItemStyle } from '~/App'
import AlbumPlayButton from '~/components/library/AlbumPlayButton'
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
import { MusicNote } from '~/components/svg/MusicNote'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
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
  const containerRef = useSignal<HTMLDivElement>()
  const grid = useStore({ numCols: 4, rowHeight: 260 })
  useVisibleTask$(({ cleanup, track }) => {
    const container = track(() => containerRef.value)
    if (!container) return
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width
      if (width <= 0) return
      grid.numCols = Math.max(1, Math.floor((width + 16) / 196))
      grid.rowHeight = (width - (grid.numCols - 1) * 16) / grid.numCols + 62
    })
    observer.observe(container)
    cleanup(() => observer.disconnect())
  })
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
            <div class="jellyfin-skeleton" data-layout={state.kind === 'albums' ? 'grid' : 'rows'} aria-hidden="true">
              {Array.from({ length: 12 }, (_, index) =>
                state.kind === 'albums' ? (
                  <div class="album-card album-card-loading" key={index}>
                    <div class="album-card-cover" />
                    <div class="album-card-details">
                      <span class="album-card-loading-line" />
                    </div>
                  </div>
                ) : (
                  <div key={index}>
                    <span class="album-card-loading-line" />
                  </div>
                )
              )}
            </div>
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
        {!state.loading && state.connected && catalog.total > 0 && state.viewKey === jellyfinScopeKey(state) && (
          <div
            class={['jellyfin-virtual-results', state.kind === 'albums' && 'jellyfin-album-results']}
            ref={containerRef}
          >
            {state.kind === 'tracks' && (
              <div class="jellyfin-list-header">
                <span>#</span>
                <span>Title</span>
                <span>Album</span>
                <span>Time</span>
                <span />
              </div>
            )}
            <VirtualList
              key={state.viewKey}
              numItems={state.kind === 'albums' ? Math.ceil(catalog.total / grid.numCols) : catalog.total}
              itemHeight={state.kind === 'albums' ? grid.rowHeight : state.kind === 'tracks' ? 56 : 48}
              overscan={state.kind === 'albums' ? 2 : 8}
              initialScrollTop={state.restoreTop}
              onScrollPositionChange={$((top) => {
                state.scrollTop = top
              })}
              onRangeChange={$(async (start, end) => {
                const cols = state.kind === 'albums' ? grid.numCols : 1
                const range = { start: start * cols, end: Math.min(catalog.total - 1, (end + 1) * cols - 1) }
                visibleRange.value = range
                await pager.value?.ensureRange(range.start, range.end)
              })}
              renderItem={component$(({ index: rowIndex, style }: { index: number; style: ListItemStyle }) => {
                const cols = state.kind === 'albums' ? grid.numCols : 1
                const indexes = Array.from({ length: cols }, (_, i) => rowIndex * cols + i).filter(
                  (i) => i < catalog.total
                )
                return (
                  <div
                    style={{
                      ...style,
                      gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                      height: `${state.kind === 'albums' ? grid.rowHeight : state.kind === 'tracks' ? 56 : 48}px`,
                    }}
                    class={state.kind === 'albums' ? 'jellyfin-virtual-album-row' : 'jellyfin-virtual-list-row'}
                  >
                    {indexes.map((index) => {
                      const item = aggregateItemAt(catalog, index)
                      if (!item) return <div key={index} class="jellyfin-loading-item" aria-label="Loading music" />
                      return item.kind === 'albums' ? (
                        <article class="album-card" key={item.id}>
                          <button
                            class="album-card-cover"
                            type="button"
                            aria-label={`Open album ${item.name}`}
                            onClick$={() => open(item, index)}
                          >
                            <span class="jellyfin-cover-fallback" aria-hidden="true">
                              <MusicNote width="24px" height="24px" />
                            </span>
                            {item.artwork && (
                              <img
                                src={item.artwork}
                                width="240"
                                height="240"
                                alt=""
                                loading="lazy"
                                decoding="async"
                                onError$={(_, image) => (image.hidden = true)}
                              />
                            )}
                          </button>
                          <div class="album-card-details">
                            <div class="album-card-heading">
                              <button
                                class="album-card-title"
                                type="button"
                                onClick$={() => open(item, index)}
                                title={item.name}
                              >
                                {item.name}
                              </button>
                              <AlbumPlayButton
                                name={item.name}
                                artist={item.artist}
                                busy={state.pendingAlbum === item.id}
                                onPlay$={$(() => playAlbum(item))}
                              />
                            </div>
                            <span class="album-card-artist" title={item.artist}>
                              {item.artist || 'Unknown artist'}
                            </span>
                          </div>
                        </article>
                      ) : (
                        <div
                          class={`jellyfin-row ${item.kind === 'artists' ? 'jellyfin-artist-row' : ''}`}
                          key={item.id}
                        >
                          <button
                            type="button"
                            class="jellyfin-open"
                            onClick$={() => open(item, index)}
                            aria-label={item.kind === 'artists' ? `Open artist ${item.name}` : `Play ${item.name}`}
                          >
                            {item.kind === 'artists' ? (
                              <NavigationIcon name="artist" />
                            ) : (
                              <span class="jellyfin-track-number">
                                {state.album ? item.trackNumber || index + 1 : index + 1}
                              </span>
                            )}
                            <span class="jellyfin-track-title">
                              <strong>{item.name}</strong>
                              {item.kind === 'tracks' && <span>{item.artist}</span>}
                            </span>
                            {item.kind === 'tracks' && (
                              <>
                                <span class="jellyfin-track-album">{item.album}</span>
                                <time>{item.duration}</time>
                              </>
                            )}
                          </button>
                          {item.kind === 'tracks' && (
                            <button
                              class="jellyfin-queue"
                              type="button"
                              aria-label={`Queue ${item.name}`}
                              title="Add to queue"
                              onClick$={async () => {
                                try {
                                  await actions.enqueueSong(jellyfinSong(item, item.artwork))
                                } catch (error) {
                                  state.error = jellyfinError(error)
                                }
                              }}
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
                                <path d="M4 6h12M4 11h12M4 16h7M17 14v8M13 18h8" />
                              </svg>
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            />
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
