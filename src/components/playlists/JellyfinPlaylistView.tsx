import { $, component$, useComputed$, useContext, useSignal, useVisibleTask$, type QRL } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import { SongRow } from '~/components/library/SongRow'
import { SongTable } from '~/components/library/SongTable'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { usePlaylistRefresh } from '~/hooks/usePlaylistRefresh'
import { jellyfinPlaylistEntryKey, jellyfinPlaylistMatches, jellyfinPlaylistPlayback } from '~/jellyfin/playlists'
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
import { isPlayingPlaylistEntry } from '~/services/playback-view'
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
  const request = useSignal(0)
  const nameInput = useSignal<HTMLInputElement>()
  const copyButton = useSignal<HTMLButtonElement>()
  const playbackError = useSignal('')
  const access = useSignal<'checking' | 'editable' | 'readOnly' | 'unknown'>('checking')
  const editing = useSignal(false)
  const editName = useSignal('')
  const editState = useSignal<'idle' | 'saving' | 'reload'>('idle')
  const editMessage = useSignal('')
  const editNameInput = useSignal<HTMLInputElement>()

  const load = $(async (refresh = false) => {
    const connection = store.musicSources.jellyfin
    const id = props.playlist.id
    if (refresh && (editState.value === 'saving' || copy.value.state === 'saving'))
      throw new Error('Finish saving the playlist before refreshing.')
    const version = ++request.value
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
    if (!(refresh && view.value.state === 'ready' && view.value.generation === connection.generation))
      view.value = { state: 'loading' }
    if (connection.state !== 'ready') return
    const current = () =>
      request.value === version &&
      props.playlist.id === id &&
      store.musicSources.jellyfin.generation === connection.generation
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
      if (refresh) throw new Error(jellyfinError(error))
    }
  })

  useVisibleTask$(({ track, cleanup }) => {
    track(() => store.musicSources.jellyfin)
    track(() => props.playlist.id)
    void load()
    cleanup(() => {
      request.value += 1
    })
  })
  usePlaylistRefresh($(() => load(true)))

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
          return {
            ...prepared,
            source: {
              kind: 'playlist',
              label,
              playlistEntries: { playlistId: props.playlist.id, ids: prepared.entryIds },
            },
          }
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
      <PageToolbar
        title={props.playlist.name}
        secondary
        items={detail.value ? { count: positions.value.length, unit: q.value.trim() ? 'match' : 'entry' } : undefined}
      >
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
              Make a local copy
            </button>
          </div>
        </div>
        {access.value === 'unknown' && detail.value && (
          <p class="playlist-editor-note">Refresh playlists to check editing access.</p>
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
                Jellyfin hasn’t identified every entry individually. Make a local copy to reorder them.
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
              Create an editable Jukebox playlist. Audio stays on Jellyfin. Copy {playable.value}{' '}
              {playable.value === 1 ? 'track' : 'tracks'} in playlist order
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
          <div class="relative flex min-h-0 flex-1 flex-col">
            {positions.value.length === 0 && (
              <p class="p-4 text-sm text-slate-400">
                {q.value.trim() ? 'No tracks match.' : 'This playlist is empty.'}
              </p>
            )}
            <SongTable
              count={positions.value.length}
              label={props.playlist.name}
              extraHeading={editing.value ? 'Manage' : undefined}
              renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
                const current = detail.value
                const position = positions.value[index]
                const entry = current?.entries[position]
                if (!current || !entry) return null
                const track = entry.state === 'playable' ? current.tracks[entry.trackId] : undefined
                const entryId = entry.state === 'playable' ? entry.entryId : undefined
                const unavailable = entry.state === 'unsupported_media' ? 'Non-audio item' : 'Unavailable track'
                return (
                  <SongRow
                    key={entryId || position}
                    index={index}
                    style={style}
                    song={track ? jellyfinSong(track) : { id: '', title: unavailable, artist: '', album: '' }}
                    disabled={!track}
                    playing={
                      !!track &&
                      isPlayingPlaylistEntry(
                        store.playback,
                        props.playlist.id,
                        jellyfinPlaylistEntryKey(current, position),
                        track.id
                      )
                    }
                    onPlay$={$(() => play(position))}
                    onQueue$={
                      track
                        ? $(async () => {
                            try {
                              await actions.enqueueSong(jellyfinSong(track))
                            } catch (error) {
                              playbackError.value = getErrorMessage(error)
                            }
                          })
                        : undefined
                    }
                    extra={editing.value}
                  >
                    {editing.value && entryId && track && (
                      <PlaylistEntryActions
                        title={track.name}
                        playlist={props.playlist.name}
                        disabled={editState.value !== 'idle'}
                        canMoveUp={current.canReorder && !q.value.trim() && position > 0}
                        canMoveDown={current.canReorder && !q.value.trim() && position < current.entries.length - 1}
                        onMove$={(direction) => edit({ kind: 'move', entryId, direction }, current.revision)}
                        onRemove$={() => edit({ kind: 'remove', entryId }, current.revision)}
                      />
                    )}
                  </SongRow>
                )
              })}
            />
          </div>
        </>
      ) : view.value.state === 'loading' ? (
        <PlaylistPending text="Loading tracks…" />
      ) : null}
      {detail.value && <PlaylistTrackSearch search={q} />}
    </section>
  )
})
