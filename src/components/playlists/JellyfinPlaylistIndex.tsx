import {
  $,
  component$,
  noSerialize,
  useComputed$,
  useContext,
  useSignal,
  useStore,
  useVisibleTask$,
  type NoSerialize,
  type QRL,
} from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { MusicSourceIcon } from '~/components/library/MusicSourceIcon'
import type { ListItemStyle } from '~/App'
import VirtualList from '~/components/Shared/VirtualList'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { listJellyfinPlaylists, type JellyfinPlaylistSummary } from '~/services/jellyfin'
import { aggregateItemAt, OffsetPager, type AggregateCatalogState } from '~/services/library-client'
import { LIBRARY_SEARCH_DELAY_MS } from '~/services/library-search'
import { LOCAL_SOURCE, musicScope } from '~/services/music-sources'
import type { PlaylistPageQuery } from '~/services/playlist-client'

type PlaylistSearch = PlaylistPageQuery & { q: string }
const ROW_HEIGHT = 44

export default component$<{
  search: string
  selectedId: string
  disabled: boolean
  onSelect$: QRL<(playlist: JellyfinPlaylistSummary) => void>
}>((props) => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const catalog = useStore<AggregateCatalogState<JellyfinPlaylistSummary>>({
    error: '',
    pages: {},
    revision: 0,
    status: 'loading',
    total: 0,
  })
  const pager = useSignal<NoSerialize<OffsetPager<JellyfinPlaylistSummary, PlaylistSearch>>>()
  const queryGeneration = useSignal<number>()
  const visibility = useComputed$(() => {
    const scope = musicScope(store.musicSources)
    const connection = store.musicSources.jellyfin
    if (scope.kind === 'selected' && scope.sourceIds.every((id) => id === LOCAL_SOURCE.id)) return 'hidden'
    if (connection.state === 'ready') {
      const selected = connection.sources.some((source) => scope.kind === 'all' || scope.sourceIds.includes(source.id))
      if (selected) return 'ready'
      return scope.kind === 'all' ? 'hidden' : 'signIn'
    }
    if (connection.state === 'unavailable') return 'unavailable'
    if (scope.kind === 'all') return 'hidden'
    return connection.state === 'checking' ? 'checking' : 'signIn'
  })

  useVisibleTask$(
    ({ cleanup }) => {
      const controller = new OffsetPager(catalog, listJellyfinPlaylists)
      pager.value = noSerialize(controller)
      cleanup(() => controller.dispose())
    },
    { strategy: 'document-ready' }
  )

  useVisibleTask$(
    ({ track, cleanup }) => {
      const controller = track(() => pager.value)
      const visible = track(() => visibility.value)
      const generation = track(() => store.musicSources.jellyfin.generation)
      const q = track(() => props.search.trim())
      if (!controller) return
      if (visible !== 'ready' || generation !== queryGeneration.value) controller.clear()
      queryGeneration.value = generation
      if (visible !== 'ready') return
      if (!q) void controller.reset({ q })
      else {
        const timer = setTimeout(() => void controller.reset({ q }), LIBRARY_SEARCH_DELAY_MS)
        cleanup(() => clearTimeout(timer))
      }
    },
    { strategy: 'document-ready' }
  )

  if (
    visibility.value === 'hidden' ||
    (visibility.value === 'ready' && catalog.status === 'ready' && catalog.total === 0 && !props.search.trim())
  )
    return null

  return (
    <details
      class="playlist-section playlist-section-grow"
      style={{ '--playlist-index-content-height': `${Math.max(2, catalog.total) * ROW_HEIGHT}px` }}
      open
    >
      <summary class="playlist-section-summary">
        <NavigationIcon name="jellyfin" />
        <span>Jellyfin</span>
        {visibility.value === 'ready' && catalog.status === 'ready' && (
          <span class="playlist-section-count">{catalog.total.toLocaleString()}</span>
        )}
        <span class="playlist-section-chevron" aria-hidden="true">
          ›
        </span>
      </summary>
      {visibility.value === 'signIn' ? (
        <div class="playlist-index-message">
          <Link class="playback-accent-text" href="/settings/library/#jellyfin-heading">
            Reconnect Jellyfin
          </Link>
        </div>
      ) : visibility.value === 'unavailable' ? (
        <div class="playlist-index-message">
          <p>Jellyfin is unavailable.</p>
          <button type="button" class="page-toolbar-button mt-2" onClick$={actions.refreshMusicSources}>
            Retry
          </button>
        </div>
      ) : visibility.value === 'checking' || catalog.status === 'loading' ? (
        <p class="playlist-index-message" role="status">
          Loading Jellyfin playlists…
        </p>
      ) : catalog.error ? (
        <div class="playlist-index-message" data-error="true">
          <p role="alert">{catalog.error}</p>
          <button type="button" class="page-toolbar-button mt-2" onClick$={() => pager.value?.reload()}>
            Retry
          </button>
        </div>
      ) : catalog.total === 0 ? (
        <p class="playlist-index-message">No Jellyfin playlists match.</p>
      ) : (
        <div class="relative min-h-0 flex-1" aria-label="Jellyfin playlists">
          <VirtualList
            numItems={catalog.total}
            itemHeight={ROW_HEIGHT}
            onRangeChange={$((start, end) => pager.value?.ensureRange(start, end))}
            renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
              const playlist = aggregateItemAt(catalog, index)
              if (!playlist) return <div style={{ ...style, height: `${ROW_HEIGHT}px` }} />
              return (
                <button
                  type="button"
                  key={playlist.id}
                  class="desktop-list-row playlist-index-row"
                  style={{ ...style, height: `${ROW_HEIGHT}px` }}
                  aria-label={playlist.name}
                  aria-current={playlist.id === props.selectedId ? 'page' : undefined}
                  disabled={props.disabled}
                  onClick$={() => props.onSelect$(playlist)}
                >
                  <span class="truncate">{playlist.name}</span>
                  <MusicSourceIcon kind="jellyfin" />
                </button>
              )
            })}
          />
        </div>
      )}
    </details>
  )
})
