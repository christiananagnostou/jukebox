import { $, component$, Slot, useSignal, type QRL } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import { MusicSourceIcon } from '~/components/library/MusicSourceIcon'
import { SidebarChevron } from '~/components/Shared/SidebarChevron'
import VirtualList from '~/components/Shared/VirtualList'
import type { usePlaylistCatalog } from '~/hooks/usePlaylistCatalog'
import type { JellyfinPlaylistSummary } from '~/services/jellyfin'
import { aggregateItemAt } from '~/services/library-client'
import { playlistAt, type PlaylistSummary } from '~/services/playlist-client'

import PlaylistPending from './PlaylistPending'

const ROW_HEIGHT = 44

export default component$<{
  catalog: ReturnType<typeof usePlaylistCatalog>
  selectedId: string
  disabled: boolean
  refreshing: boolean
  filtered: boolean
  onSelect$: QRL<(playlist: PlaylistSummary | JellyfinPlaylistSummary) => void>
}>((props) => {
  const catalog = props.catalog
  const expanded = useSignal(true)
  return (
    <section class="playlist-saved" aria-label="Your playlists">
      <div class="playlist-index-heading">
        <button
          type="button"
          class="sidebar-disclosure-summary"
          aria-expanded={expanded.value}
          aria-controls="saved-playlists"
          onClick$={() => {
            expanded.value = !expanded.value
          }}
        >
          <span>Your playlists</span>
          <SidebarChevron />
        </button>
        <Slot name="refresh" />
      </div>
      <Slot name="feedback" />
      <div id="saved-playlists" class="playlist-saved-content" hidden={!expanded.value}>
        {catalog.saved.error && (
          <div class="playlist-index-message" data-error="true">
            <p role="alert">{catalog.saved.error}</p>
            <button type="button" class="page-utility-button" onClick$={catalog.reloadSaved}>
              Retry saved playlists
            </button>
          </div>
        )}
        {catalog.serverError.value && (
          <div class="playlist-index-message" data-error="true">
            <p role="alert">{catalog.serverError.value}</p>
            <button type="button" class="page-utility-button" onClick$={catalog.reloadServer}>
              Retry Jellyfin
            </button>
          </div>
        )}
        {catalog.access.value === 'signIn' && (
          <p class="playlist-index-message">
            <Link class="playback-accent-text" href="/settings/library/#jellyfin-heading">
              Reconnect Jellyfin
            </Link>
          </p>
        )}
        {catalog.access.value === 'checking' && !catalog.search.value.trim() && (
          <PlaylistPending text="Waiting for Jellyfin. Check for a system sign-in prompt." delay={2000}>
            <Link class="playback-accent-text" href="/settings/library/#jellyfin-heading">
              Connection settings
            </Link>
          </PlaylistPending>
        )}
        {catalog.total.value === 0 &&
          (catalog.pending.value
            ? !catalog.search.value &&
              !props.refreshing &&
              catalog.access.value !== 'checking' && <PlaylistPending text="Loading playlists…" />
            : !catalog.saved.error &&
              !catalog.serverError.value &&
              catalog.access.value !== 'signIn' && (
                <p class="playlist-index-message">
                  {catalog.search.value.trim() || props.filtered
                    ? 'No saved playlists match.'
                    : 'Create a playlist to collect tracks for later.'}
                </p>
              ))}
        <div class="relative min-h-0 flex-1">
          <VirtualList
            numItems={catalog.total.value}
            itemHeight={ROW_HEIGHT}
            onRangeChange={$((start, end) => {
              catalog.range.value = { start, end }
            })}
            renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
              const playlist =
                index < catalog.saved.total
                  ? playlistAt(catalog.saved, index)
                  : catalog.serverVisible.value
                    ? aggregateItemAt(catalog.server, index - catalog.saved.total)
                    : undefined
              if (!playlist) return <div style={style} />
              const fromServer = playlist.kind === 'jellyfin'
              const count = playlist.kind === 'manual' ? playlist.entryCount : undefined
              const matches = playlist.matchingTracks
              const caption = matches ? `${matches} matching ${matches === 1 ? 'track' : 'tracks'}` : count
              return (
                <button
                  type="button"
                  key={playlist.id}
                  data-browse-item={playlist.id}
                  class="desktop-list-row playlist-index-row"
                  style={{ ...style, height: `${ROW_HEIGHT}px` }}
                  aria-label={caption === undefined ? playlist.name : `${playlist.name} ${caption}`}
                  aria-description={fromServer ? 'Jellyfin playlist' : 'Jukebox playlist'}
                  aria-current={playlist.id === props.selectedId ? 'page' : undefined}
                  disabled={props.disabled}
                  onClick$={() => props.onSelect$(playlist)}
                >
                  <span class="truncate">{playlist.name}</span>
                  <span class="playlist-row-meta">
                    {caption}
                    <MusicSourceIcon kind={fromServer ? 'jellyfin' : 'local'} />
                  </span>
                </button>
              )
            })}
          />
        </div>
      </div>
    </section>
  )
})
