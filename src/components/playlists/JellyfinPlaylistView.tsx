import { $, component$, useComputed$, useContext, useSignal, useVisibleTask$, type QRL } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import TrackMetadataCells from '~/components/library/TrackMetadataCells'
import VirtualList from '~/components/Shared/VirtualList'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { jellyfinPlaylistMatches, jellyfinPlaylistPlayback } from '~/jellyfin/playlists'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import {
  copyJellyfinPlaylist,
  getJellyfinPlaylist,
  jellyfinError,
  jellyfinSong,
  type JellyfinPlaylistDetail,
  type JellyfinPlaylistSummary,
} from '~/services/jellyfin'
import { LIBRARY_SEARCH_MAX_LENGTH } from '~/services/library-search'
import type { PlaylistSummary } from '~/services/playlist-client'
import { getErrorMessage } from '~/utils/Errors'
import { PLAYLIST_BUTTON_CLASS as BUTTON, PLAYLIST_FORM_CONTROL_CLASS as INPUT } from './styles'

type PlaylistView =
  | { state: 'loading' | 'signIn' }
  | { state: 'error'; message: string }
  | { state: 'ready'; generation: number; detail: JellyfinPlaylistDetail }

type Copy = { state: 'closed' } | { state: 'review'; name: string; error?: string } | { state: 'saving'; name: string }

const ROW_HEIGHT = 52
const GRID = 'grid grid-cols-[40px_minmax(0,1.2fr)_minmax(0,.85fr)_minmax(0,.85fr)_80px]'

export default component$<{
  playlist: JellyfinPlaylistSummary
  onCopied$: QRL<(playlist: PlaylistSummary, copiedFrom: string) => Promise<void>>
}>((props) => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const view = useSignal<PlaylistView>({ state: 'loading' })
  const copy = useSignal<Copy>({ state: 'closed' })
  const q = useSignal('')
  const reload = useSignal(0)
  const nameInput = useSignal<HTMLInputElement>()
  const copyButton = useSignal<HTMLButtonElement>()
  const playbackError = useSignal('')

  useVisibleTask$(async ({ track, cleanup }) => {
    const connection = track(() => store.musicSources.jellyfin)
    const id = track(() => props.playlist.id)
    track(() => reload.value)
    copy.value = { state: 'closed' }
    playbackError.value = ''
    if (connection.state === 'disconnected') {
      view.value = { state: 'signIn' }
      return
    }
    if (connection.state === 'unavailable') {
      view.value = { state: 'error', message: connection.message }
      return
    }
    view.value = { state: 'loading' }
    if (connection.state !== 'ready') return
    let active = true
    const current = () => active && store.musicSources.jellyfin.generation === connection.generation
    cleanup(() => {
      active = false
    })
    try {
      const detail = await getJellyfinPlaylist(id)
      if (current()) view.value = { state: 'ready', generation: connection.generation, detail }
    } catch (error) {
      if (!current()) return
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      view.value = code === 'disconnected' ? { state: 'signIn' } : { state: 'error', message: jellyfinError(error) }
    }
  })

  useVisibleTask$(({ track }) => {
    track(() => nameInput.value)?.focus()
  })

  const detail = useComputed$(() => {
    const current = view.value
    const connection = store.musicSources.jellyfin
    return current.state === 'ready' && connection.state === 'ready' && current.generation === connection.generation
      ? current.detail
      : undefined
  })
  const positions = useComputed$(() => (detail.value ? jellyfinPlaylistMatches(detail.value, q.value) : []))
  const playable = useComputed$(() => detail.value?.entries.filter((entry) => entry.state === 'playable').length ?? 0)
  const skipped = useComputed$(() => (detail.value?.entries.length ?? 0) - playable.value)

  const play = $(async (position?: number) => {
    const current = detail.value
    if (!current) return
    const prepared = jellyfinPlaylistPlayback(current, position)
    if (!prepared) return
    const generation = store.musicSources.jellyfin.generation
    const label = props.playlist.name
    playbackError.value = ''
    try {
      await actions.playSelection(
        $(() => {
          if (store.musicSources.jellyfin.generation !== generation) return undefined
          return { ...prepared, source: { kind: 'playlist', label } }
        })
      )
    } catch (error) {
      if (store.musicSources.jellyfin.generation === generation) playbackError.value = getErrorMessage(error)
    }
  })

  const submitCopy = $(async () => {
    const current = detail.value
    const review = copy.value
    if (!current || review.state !== 'review' || !review.name.trim()) return
    copy.value = { state: 'saving', name: review.name }
    const generation = store.musicSources.jellyfin.generation
    try {
      const saved = await copyJellyfinPlaylist(props.playlist.id, current.revision, review.name)
      copy.value = { state: 'closed' }
      await props.onCopied$(saved, props.playlist.id)
    } catch (error) {
      if (generation === store.musicSources.jellyfin.generation)
        copy.value = { state: 'review', name: review.name, error: jellyfinError(error) }
    }
  })

  return (
    <section class="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={props.playlist.name}>
      <PageToolbar title={props.playlist.name} secondary>
        <button class="page-toolbar-button" type="button" disabled={!playable.value} onClick$={() => play()}>
          Play playlist
        </button>
        <button
          class="page-toolbar-button"
          type="button"
          ref={copyButton}
          disabled={!playable.value || copy.value.state === 'saving'}
          aria-controls="jellyfin-copy-form"
          aria-expanded={copy.value.state !== 'closed'}
          onClick$={() => {
            if (copy.value.state === 'review') nameInput.value?.focus()
            else copy.value = { state: 'review', name: props.playlist.name }
          }}
        >
          Copy to Jukebox
        </button>
        <button
          class="page-toolbar-button"
          type="button"
          disabled={view.value.state === 'signIn' || view.value.state === 'loading' || copy.value.state === 'saving'}
          onClick$={async () => {
            if (store.musicSources.jellyfin.state === 'unavailable') await actions.refreshMusicSources()
            else reload.value += 1
          }}
        >
          Reload playlist
        </button>
      </PageToolbar>
      <div class="playlist-detail-status">
        <p class="flex items-center gap-2 text-xs text-slate-400">
          <NavigationIcon name="jellyfin" />
          <span>Jellyfin · Read-only</span>
          {detail.value && (
            <span>
              · {playable.value} playable{skipped.value ? ` · ${skipped.value} skipped` : ''}
            </span>
          )}
        </p>
        {detail.value && copy.value.state !== 'closed' ? (
          <form
            id="jellyfin-copy-form"
            class="mt-3 grid gap-2"
            aria-label="Copy playlist to Jukebox"
            preventdefault:submit
            onSubmit$={submitCopy}
          >
            <p class="text-xs text-slate-400">
              Copy {playable.value} {playable.value === 1 ? 'track' : 'tracks'} in playlist order
              {skipped.value > 0 ? ` and skip ${skipped.value} unavailable or non-audio items.` : '.'}
            </p>
            <div class="flex flex-wrap items-center gap-2">
              <label class="sr-only" for="jellyfin-copy-name">
                Playlist name
              </label>
              <input
                ref={nameInput}
                class={`${INPUT} min-w-0 grow`}
                id="jellyfin-copy-name"
                value={copy.value.name}
                maxLength={200}
                required
                disabled={copy.value.state === 'saving'}
                onInput$={(_, input) => {
                  copy.value = { state: 'review', name: input.value }
                }}
              />
              <button type="submit" class={BUTTON} disabled={copy.value.state === 'saving' || !copy.value.name.trim()}>
                {copy.value.state === 'saving' ? 'Copying…' : 'Create copy'}
              </button>
              <button
                type="button"
                class={BUTTON}
                disabled={copy.value.state === 'saving'}
                onClick$={() => {
                  copy.value = { state: 'closed' }
                  copyButton.value?.focus()
                }}
              >
                Cancel
              </button>
            </div>
            {copy.value.state === 'review' && copy.value.error && (
              <p class="text-xs text-red-300" role="alert">
                {copy.value.error}
              </p>
            )}
          </form>
        ) : null}
        {view.value.state === 'signIn' && (
          <Link class="playback-accent-text mt-2 inline-block text-sm" href="/settings/library/#jellyfin-heading">
            Reconnect Jellyfin
          </Link>
        )}
        {view.value.state === 'error' && (
          <p class="mt-2 text-sm text-red-300" role="alert">
            {view.value.message}
          </p>
        )}
        {playbackError.value && (
          <p class="mt-2 text-sm text-red-300" role="alert">
            {playbackError.value}
          </p>
        )}
      </div>

      {detail.value ? (
        <>
          <div class="flex items-center gap-3 border-b border-gray-700 px-3 py-2">
            <input
              type="search"
              class={`${INPUT} min-w-0 flex-1`}
              aria-label="Search tracks in this playlist"
              placeholder="Search tracks"
              value={q.value}
              maxLength={LIBRARY_SEARCH_MAX_LENGTH}
              onInput$={(_, input) => {
                q.value = input.value
              }}
            />
            {q.value.trim() && (
              <span class="text-xs tabular-nums text-slate-400">{positions.value.length} matches</span>
            )}
          </div>
          <div
            class={`${GRID} min-h-[30px] border-b border-gray-700 text-xs text-slate-400`}
            style={{ paddingRight: 'var(--scrollbar-width)' }}
          >
            <span class="flex items-center px-2">#</span>
            <span class="flex items-center border-l border-gray-700 px-3">Title</span>
            <span class="flex items-center border-l border-gray-700 px-3">Artist</span>
            <span class="flex items-center border-l border-gray-700 px-3">Album</span>
            <span class="flex items-center border-l border-gray-700 px-3">Time</span>
          </div>
          <div class="relative min-h-0 flex-1">
            {positions.value.length === 0 && (
              <p class="p-4 text-sm text-slate-400">
                {q.value.trim() ? 'No tracks match.' : 'This playlist is empty.'}
              </p>
            )}
            <VirtualList
              numItems={positions.value.length}
              itemHeight={ROW_HEIGHT}
              renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
                const current = detail.value
                const position = positions.value[index]
                const entry = current?.entries[position]
                if (!current || !entry) return null
                const track = entry.state === 'playable' ? current.tracks[entry.trackId] : undefined
                const unavailable = entry.state === 'unsupported_media' ? 'Non-audio item' : 'Unavailable track'
                return (
                  <div
                    key={position}
                    class={`${GRID} border-b border-gray-800 text-sm`}
                    style={{ ...style, height: `${ROW_HEIGHT}px` }}
                  >
                    <span class="flex items-center px-2 tabular-nums text-slate-500">{position + 1}</span>
                    {track ? (
                      <button
                        type="button"
                        aria-label={`Play ${track.name} by ${track.artist || 'Unknown artist'}`}
                        class="flex min-w-0 items-center border-l border-gray-800 px-3 text-left hover:bg-gray-800"
                        onClick$={() => play(position)}
                      >
                        <span class="truncate">{track.name}</span>
                      </button>
                    ) : (
                      <span class="flex min-w-0 items-center border-l border-gray-800 px-3 text-slate-500">
                        <span class="truncate">{unavailable}</span>
                      </span>
                    )}
                    <TrackMetadataCells
                      artist={track?.artist || ''}
                      album={track?.album || ''}
                      song={track && jellyfinSong(track)}
                    />
                    <span class="flex items-center border-l border-gray-800 px-3 text-xs text-slate-400">
                      {track?.duration || '-'}
                    </span>
                  </div>
                )
              })}
            />
          </div>
        </>
      ) : view.value.state === 'loading' ? (
        <p class="p-4 text-sm text-slate-400" role="status">
          Loading playlist…
        </p>
      ) : null}
    </section>
  )
})
