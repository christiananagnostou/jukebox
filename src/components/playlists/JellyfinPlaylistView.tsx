import { $, component$, useComputed$, useContext, useSignal, useVisibleTask$, type QRL } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import TrackMetadataCells from '~/components/library/TrackMetadataCells'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import VirtualList from '~/components/Shared/VirtualList'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { jellyfinPlaylistMatches, jellyfinPlaylistPlayback } from '~/jellyfin/playlists'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import {
  copyJellyfinPlaylist,
  editJellyfinPlaylist,
  getJellyfinPlaylist,
  getJellyfinPlaylistEditAccess,
  jellyfinError,
  jellyfinItemId,
  jellyfinSong,
  type JellyfinPlaylistDetail,
  type JellyfinPlaylistEdit,
  type JellyfinPlaylistSummary,
} from '~/services/jellyfin'
import type { PlaylistSummary } from '~/services/playlist-client'
import { getErrorMessage } from '~/utils/Errors'

import PlaylistEntryActions from './PlaylistEntryActions'
import PlaylistPending from './PlaylistPending'
import PlaylistTrackSearch from './PlaylistTrackSearch'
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
  onRenamed$: QRL<(id: string, name: string) => Promise<void>>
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
  const access = useSignal<'checking' | 'editable' | 'readOnly' | 'unknown'>('checking')
  const editing = useSignal(false)
  const editName = useSignal('')
  const editState = useSignal<'idle' | 'saving' | 'reload'>('idle')
  const editMessage = useSignal('')
  const editNameInput = useSignal<HTMLInputElement>()

  useVisibleTask$(async ({ track, cleanup }) => {
    const connection = track(() => store.musicSources.jellyfin)
    const id = track(() => props.playlist.id)
    track(() => reload.value)
    copy.value = { state: 'closed' }
    access.value = 'checking'
    editing.value = false
    editState.value = 'idle'
    editMessage.value = ''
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
    void getJellyfinPlaylistEditAccess(id).then(
      (rights) => {
        if (!current()) return
        access.value = rights.canEdit ? 'editable' : 'readOnly'
        if (rights.name && rights.name !== props.playlist.name) void props.onRenamed$(id, rights.name)
      },
      () => {
        if (current()) access.value = 'unknown'
      }
    )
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
  useVisibleTask$(({ track }) => {
    track(() => editNameInput.value)?.focus()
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
  const currentTrack = useComputed$(() =>
    store.playback.current?.state === 'ready' ? store.playback.current.song.id : ''
  )
  const addHint = useComputed$(() =>
    !jellyfinItemId(currentTrack.value)
      ? 'Play a Jellyfin track to add it.'
      : detail.value?.tracks[currentTrack.value]
        ? 'This track is already in the playlist.'
        : ''
  )

  const edit = $(async (operation: JellyfinPlaylistEdit, revision?: string) => {
    const original = detail.value
    if (!original || !editing.value || access.value !== 'editable' || editState.value !== 'idle') return
    const id = props.playlist.id
    const generation = store.musicSources.jellyfin.generation
    const current = () => store.musicSources.jellyfin.generation === generation && props.playlist.id === id
    editState.value = 'saving'
    editMessage.value = ''
    let saved = false
    try {
      await editJellyfinPlaylist(id, revision ?? original.revision, operation)
      saved = true
      if (!current()) return
      if (operation.kind === 'rename') await props.onRenamed$(id, operation.name.trim())
      else {
        const updated = await getJellyfinPlaylist(id)
        if (!current()) return
        view.value = { state: 'ready', generation, detail: updated }
      }
      editState.value = 'idle'
      editMessage.value = 'Saved on Jellyfin.'
    } catch (error) {
      if (!current()) return
      editState.value = 'reload'
      editMessage.value = saved
        ? 'Saved on Jellyfin. Reload the playlist to see the latest tracks.'
        : jellyfinError(error)
    }
  })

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
        <PlaylistTrackSearch search={q} count={detail.value ? positions.value.length : undefined} />
        <button class="page-toolbar-button" type="button" disabled={!playable.value} onClick$={() => play()}>
          Play playlist
        </button>
      </PageToolbar>
      <div class="playlist-detail-status">
        <div class="playlist-server-tools">
          <p class="flex items-center gap-2">
            <NavigationIcon name="jellyfin" />
            <span>{access.value === 'readOnly' ? 'Jellyfin · Read-only' : 'Jellyfin'}</span>
            {detail.value && skipped.value > 0 && <span>· {skipped.value} skipped</span>}
          </p>
          <div class="flex flex-wrap items-center gap-2">
            {access.value === 'editable' && detail.value && (
              <button
                type="button"
                class="page-utility-button"
                aria-expanded={editing.value}
                aria-controls="jellyfin-playlist-editor"
                disabled={editState.value === 'saving' || copy.value.state === 'saving'}
                onClick$={() => {
                  editing.value = !editing.value
                  editName.value = props.playlist.name
                  copy.value = { state: 'closed' }
                }}
              >
                {editing.value ? 'Done editing' : 'Edit playlist'}
              </button>
            )}
            <button
              class="page-utility-button"
              type="button"
              ref={copyButton}
              disabled={!playable.value || copy.value.state === 'saving' || editState.value === 'saving'}
              aria-controls="jellyfin-copy-form"
              aria-expanded={copy.value.state !== 'closed'}
              onClick$={() => {
                editing.value = false
                if (copy.value.state === 'review') nameInput.value?.focus()
                else copy.value = { state: 'review', name: props.playlist.name }
              }}
            >
              Copy to Jukebox
            </button>
            <button
              class="page-utility-button"
              type="button"
              disabled={
                view.value.state === 'signIn' ||
                view.value.state === 'loading' ||
                copy.value.state === 'saving' ||
                editState.value === 'saving'
              }
              onClick$={async () => {
                if (store.musicSources.jellyfin.state === 'unavailable') await actions.refreshMusicSources()
                else reload.value += 1
              }}
            >
              Reload playlist
            </button>
          </div>
        </div>
        {access.value === 'unknown' && detail.value && (
          <p class="playlist-editor-note">Reload to check editing access.</p>
        )}
        {editing.value && detail.value && (
          <div id="jellyfin-playlist-editor" class="playlist-editor">
            <form
              class="flex flex-wrap items-center gap-2"
              aria-label="Rename Jellyfin playlist"
              preventdefault:submit
              onSubmit$={() => edit({ kind: 'rename', name: editName.value, previousName: props.playlist.name })}
            >
              <input
                ref={editNameInput}
                type="text"
                class={INPUT}
                aria-label="Playlist name"
                maxLength={200}
                required
                value={editName.value}
                disabled={editState.value !== 'idle'}
                onInput$={(_, input) => {
                  editName.value = input.value
                }}
              />
              <button
                type="submit"
                class="page-utility-button"
                disabled={
                  editState.value !== 'idle' || !editName.value.trim() || editName.value.trim() === props.playlist.name
                }
              >
                Save name
              </button>
            </form>
            <button
              type="button"
              class="page-utility-button"
              title={addHint.value || 'Add the current track to this Jellyfin playlist'}
              disabled={!!addHint.value || editState.value !== 'idle'}
              onClick$={() => edit({ kind: 'add', trackId: currentTrack.value })}
            >
              Add current track
            </button>
            {addHint.value && <span class="playlist-editor-note">{addHint.value}</span>}
            {!detail.value.canReorder && playable.value > 0 && (
              <p class="playlist-editor-note">
                Jellyfin hasn’t identified every entry individually. Copy to Jukebox to reorder them.
              </p>
            )}
          </div>
        )}
        {editMessage.value && (
          <p class="playlist-editor-note" role={editState.value === 'reload' ? 'alert' : 'status'}>
            {editMessage.value}
          </p>
        )}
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
          <div
            class={`${GRID} min-h-[30px] border-b border-gray-700 text-xs text-slate-400`}
            style={{ paddingRight: 'var(--scrollbar-width)' }}
          >
            <span class="flex items-center px-2">#</span>
            <span class="flex items-center border-l border-gray-700 px-3">Title</span>
            <span class="flex items-center border-l border-gray-700 px-3">Artist</span>
            <span class="flex items-center border-l border-gray-700 px-3">Album</span>
            <span class="flex items-center border-l border-gray-700 px-3">{editing.value ? 'Actions' : 'Time'}</span>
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
                const entryId = entry.state === 'playable' ? entry.entryId : undefined
                const unavailable = entry.state === 'unsupported_media' ? 'Non-audio item' : 'Unavailable track'
                return (
                  <div
                    key={entryId || `${position}-${track?.id ?? entry.state}`}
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
                    <span class="flex items-center justify-center border-l border-gray-800 text-xs text-slate-400">
                      {editing.value && entryId && track ? (
                        <PlaylistEntryActions
                          title={track.name}
                          playlist={props.playlist.name}
                          disabled={editState.value !== 'idle'}
                          canMoveUp={current.canReorder && !q.value.trim() && position > 0}
                          canMoveDown={current.canReorder && !q.value.trim() && position < current.entries.length - 1}
                          onMove$={(direction) => edit({ kind: 'move', entryId, direction }, current.revision)}
                          onRemove$={() => edit({ kind: 'remove', entryId }, current.revision)}
                        />
                      ) : editing.value ? (
                        '—'
                      ) : (
                        track?.duration || '-'
                      )}
                    </span>
                  </div>
                )
              })}
            />
          </div>
        </>
      ) : view.value.state === 'loading' ? (
        <PlaylistPending text="Loading tracks…" />
      ) : null}
    </section>
  )
})
