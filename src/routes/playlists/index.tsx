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
import type { DocumentHead } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import { useJellyfinTrackMetadata } from '~/hooks/useJellyfinTrackMetadata'
import { MusicSourceIcon } from '~/components/library/MusicSourceIcon'
import { JellyfinTrackAvailability } from '~/components/library/JellyfinTrackAvailability'
import TrackMetadataCells from '~/components/library/TrackMetadataCells'
import BuiltInCollectionView from '~/components/playlists/BuiltInCollectionView'
import JellyfinPlaylistIndex from '~/components/playlists/JellyfinPlaylistIndex'
import JellyfinPlaylistView from '~/components/playlists/JellyfinPlaylistView'
import M3uImportView from '~/components/playlists/M3uImportView'
import SmartPlaylistView from '~/components/playlists/SmartPlaylistView'
import { BUILT_IN_COLLECTIONS } from '~/components/playlists/built-in-collections'
import {
  PLAYLIST_BUTTON_CLASS as BUTTON_CLASS,
  PLAYLIST_FORM_CONTROL_CLASS as INPUT_CLASS,
} from '~/components/playlists/styles'
import VirtualList from '~/components/Shared/VirtualList'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { LIBRARY_SEARCH_DELAY_MS, LIBRARY_SEARCH_MAX_LENGTH } from '~/services/library-search'
import type { JellyfinPlaylistSummary } from '~/services/jellyfin'
import { LOCAL_SOURCE, musicScope } from '~/services/music-sources'
import { playbackSong } from '~/services/playback-view'
import { type BuiltInCollectionKind, resolvePlaybackTracks } from '~/services/library-client'
import {
  pickM3uExport,
  pickM3uImport,
  previewM3uExport,
  type M3uExportResult,
  type M3uImportPreview,
  type M3uImportResult,
} from '~/services/m3u-client'
import {
  addPlaylistEntries,
  createPlaylist,
  deletePlaylist,
  duplicatePlaylist,
  getPlaylistPlayback,
  isManualPlaylistKind,
  playlistAt,
  type PlaylistCatalogState,
  type PlaylistEntry,
  playlistEntryAt,
  PlaylistEntryPager,
  PLAYLIST_ENTRY_PAGE_SIZE,
  playlistErrorMessage,
  PlaylistPager,
  type PlaylistSummary,
  removePlaylistEntries,
  renamePlaylist,
  movePlaylistEntry,
  type PlaylistMoveDirection,
} from '~/services/playlist-client'
import { StoreActionsContext, StoreContext } from '../layout'

const PLAYLIST_ROW_HEIGHT = 44
const ENTRY_ROW_HEIGHT = 52
function catalogState<Item>(): PlaylistCatalogState<Item> {
  return { error: '', pages: {}, status: 'loading', total: 0 }
}

export default component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const playlists = useStore(catalogState<PlaylistSummary>())
  const entries = useStore(catalogState<PlaylistEntry>())
  const playlistPager = useSignal<NoSerialize<PlaylistPager>>()
  const entryPager = useSignal<NoSerialize<PlaylistEntryPager>>()
  const entryRange = useSignal({ start: 0, end: 0 })
  const retainedRemoteIds = useComputed$(() =>
    Object.values(entries.pages).flatMap((page) =>
      page.filter((entry) => entry.sourceId !== LOCAL_SOURCE.id).map((entry) => entry.songId)
    )
  )
  const visibleRemoteIds = useComputed$(() => {
    const { start, end } = entryRange.value
    const ids: string[] = []
    for (let index = start; index <= Math.min(end, entries.total - 1); index += 1) {
      const entry = playlistEntryAt(entries, index)
      if (entry && entry.sourceId !== LOCAL_SOURCE.id) ids.push(entry.songId)
    }
    return ids
  })
  const remote = useJellyfinTrackMetadata(retainedRemoteIds, visibleRemoteIds)
  const nameSearch = useSignal('')
  const entrySearch = useSignal('')
  const exportSummaryRef = useSignal<HTMLElement>()
  const exportPreview = useSignal<{ playlistId: string; summary: M3uExportResult }>()
  const state = useStore({
    action: '',
    confirmDelete: false,
    createName: '',
    duplicateName: '',
    duplicating: false,
    editing: false,
    error: '',
    importPreview: null as M3uImportPreview | null,
    notice: '',
    renameName: '',
    selectedBuiltIn: '' as '' | BuiltInCollectionKind,
    selectedId: '',
    selectedKind: '' as '' | PlaylistSummary['kind'] | 'jellyfin',
    selectedName: '',
    smartCreating: false,
  })

  useVisibleTask$(({ cleanup }) => {
    const playlistsController = new PlaylistPager(playlists)
    const entriesController = new PlaylistEntryPager(entries)
    playlistPager.value = noSerialize(playlistsController)
    entryPager.value = noSerialize(entriesController)

    cleanup(() => {
      playlistsController.dispose()
      entriesController.dispose()
      playlistPager.value = undefined
      entryPager.value = undefined
    })
  })

  useTask$(({ track, cleanup }) => {
    const controller = track(() => playlistPager.value)
    const preference = track(() => store.musicSources.preference.state)
    const scope = track(() => musicScope(store.musicSources))
    const q = track(() => nameSearch.value.trim())
    if (!controller || preference !== 'ready') return
    const sourceIds = scope.kind === 'selected' ? [...scope.sourceIds] : undefined
    const next = q ? setTimeout(() => void controller.reset({ q, sourceIds }), LIBRARY_SEARCH_DELAY_MS) : undefined
    if (!q) void controller.reset({ sourceIds })
    else cleanup(() => clearTimeout(next))
  })

  useTask$(({ track }) => {
    const controller = track(() => entryPager.value)
    const selectedId = track(() => state.selectedId)
    const selectedBuiltIn = track(() => state.selectedBuiltIn)
    const selectedKind = track(() => state.selectedKind)
    const smartCreating = track(() => state.smartCreating)
    const importToken = track(() => state.importPreview?.token || '')
    state.confirmDelete = false
    state.duplicating = false
    state.editing = false
    exportPreview.value = undefined
    entrySearch.value = ''
    entryRange.value = { start: 0, end: 0 }
    if (selectedBuiltIn || smartCreating || importToken || selectedKind === 'smart') {
      controller?.clear()
    } else if (!selectedId || !isManualPlaylistKind(selectedKind)) {
      controller?.clear()
    }
  })

  useTask$(({ track, cleanup }) => {
    const controller = track(() => entryPager.value)
    const id = track(() => state.selectedId)
    const kind = track(() => state.selectedKind)
    const q = track(() => entrySearch.value.trim())
    const connection = track(() => store.musicSources.jellyfin)
    if (!controller || !id || kind !== 'manual') return
    if (!q) {
      void controller.reset(id)
      return
    }
    const jellyfinSources = connection.state === 'ready' ? connection.sources.map((source) => source.id) : []
    const timer = setTimeout(() => void controller.reset(id, { q, jellyfinSources }), LIBRARY_SEARCH_DELAY_MS)
    cleanup(() => clearTimeout(timer))
  })

  useVisibleTask$(({ track }) => {
    track(() => exportSummaryRef.value)?.focus()
  })

  const selectPlaylist = $((playlist: PlaylistSummary | JellyfinPlaylistSummary) => {
    state.error = ''
    state.notice = ''
    state.selectedBuiltIn = ''
    state.duplicating = false
    state.importPreview = null
    state.smartCreating = false
    state.selectedId = playlist.id
    state.selectedKind = playlist.kind
    state.selectedName = playlist.name
    state.renameName = playlist.name
  })

  const jellyfinPlaylistCopied = $(async (playlist: PlaylistSummary, copiedFrom: string) => {
    void playlistPager.value?.reload()
    if (state.selectedKind !== 'jellyfin' || state.selectedId !== copiedFrom) return
    await selectPlaylist(playlist)
    state.notice = `Copied ${playlist.entryCount} ${playlist.entryCount === 1 ? 'track' : 'tracks'} from Jellyfin.`
  })

  const selectBuiltIn = $((kind: BuiltInCollectionKind) => {
    state.error = ''
    state.notice = ''
    state.selectedBuiltIn = kind
    state.duplicating = false
    state.importPreview = null
    state.smartCreating = false
    state.selectedId = ''
    state.selectedKind = ''
    state.selectedName = ''
  })

  const beginSmartPlaylist = $(() => {
    if (state.action) return
    state.error = ''
    state.importPreview = null
    state.notice = ''
    state.selectedBuiltIn = ''
    state.selectedId = ''
    state.selectedKind = ''
    state.selectedName = ''
    state.smartCreating = true
  })

  const smartPlaylistCreated = $(async (playlist: PlaylistSummary) => {
    state.importPreview = null
    state.smartCreating = false
    state.selectedBuiltIn = ''
    state.selectedId = playlist.id
    state.selectedKind = 'smart'
    state.selectedName = playlist.name
    state.notice = `Created ${playlist.name}.`
    await playlistPager.value?.reload()
  })

  const smartPlaylistUpdated = $(async (playlist: PlaylistSummary) => {
    state.selectedName = playlist.name
    state.notice = `Updated ${playlist.name}.`
    await playlistPager.value?.reload()
  })

  const smartPlaylistDeleted = $(async () => {
    const deletedName = state.selectedName
    state.selectedId = ''
    state.selectedKind = ''
    state.selectedName = ''
    state.notice = `Deleted ${deletedName}.`
    await playlistPager.value?.reload()
  })

  const beginM3uImport = $(async () => {
    if (state.action) return
    state.action = 'import-picker'
    state.error = ''
    state.notice = ''
    try {
      const preview = await pickM3uImport()
      if (!preview) return
      state.selectedBuiltIn = ''
      state.selectedId = ''
      state.selectedKind = ''
      state.selectedName = ''
      state.smartCreating = false
      state.importPreview = preview
    } catch (error) {
      state.error = playlistErrorMessage(error, 'Jukebox could not inspect that playlist file.')
    } finally {
      state.action = ''
    }
  })

  const m3uImportBusyChanged = $((busy: boolean) => {
    if (busy) state.action = 'import-review'
    else if (state.action === 'import-review') state.action = ''
  })

  const m3uImportApplied = $(async (result: M3uImportResult) => {
    state.importPreview = null
    state.selectedBuiltIn = ''
    state.smartCreating = false
    state.selectedId = result.playlist.id
    state.selectedKind = 'manual'
    state.selectedName = result.playlist.name
    state.renameName = result.playlist.name
    state.notice = `Imported ${result.playlist.entryCount} ${result.playlist.entryCount === 1 ? 'track' : 'tracks'}${
      result.skippedEntries ? ` and skipped ${result.skippedEntries}` : ''
    }.`
    await playlistPager.value?.reload()
  })

  const m3uImportDiscarded = $(() => {
    state.importPreview = null
    state.notice = 'Playlist import discarded.'
  })

  const createPlaylistRecord = $(async () => {
    const name = state.createName.trim()
    if (!name || state.action) return
    state.action = 'create'
    state.error = ''
    state.notice = ''
    try {
      const created = await createPlaylist(name)
      state.createName = ''
      state.importPreview = null
      state.selectedBuiltIn = ''
      state.smartCreating = false
      state.selectedId = created.id
      state.selectedKind = 'manual'
      state.selectedName = created.name
      state.renameName = created.name
      state.notice = `Created ${created.name}.`
      await playlistPager.value?.reload()
    } catch (error) {
      state.error = playlistErrorMessage(error, 'Jukebox could not create that playlist.')
    } finally {
      state.action = ''
    }
  })

  const renamePlaylistRecord = $(async () => {
    const name = state.renameName.trim()
    if (!state.selectedId || !isManualPlaylistKind(state.selectedKind) || !name || state.action) return
    state.action = 'rename'
    state.error = ''
    state.notice = ''
    try {
      const renamed = await renamePlaylist(state.selectedId, name)
      state.selectedName = renamed.name
      state.renameName = renamed.name
      state.editing = false
      state.notice = `Renamed playlist to ${renamed.name}.`
      await playlistPager.value?.reload()
    } catch (error) {
      state.error = playlistErrorMessage(error, 'Jukebox could not rename that playlist.')
    } finally {
      state.action = ''
    }
  })

  const deletePlaylistRecord = $(async () => {
    if (!state.selectedId || !isManualPlaylistKind(state.selectedKind) || state.action !== '') return
    state.action = 'delete'
    state.error = ''
    state.notice = ''
    try {
      const deletedName = state.selectedName
      await deletePlaylist(state.selectedId)
      state.selectedId = ''
      state.selectedKind = ''
      state.selectedName = ''
      state.renameName = ''
      state.confirmDelete = false
      state.notice = `Deleted ${deletedName}.`
      await playlistPager.value?.reload()
    } catch (error) {
      state.error = playlistErrorMessage(error, 'Jukebox could not delete that playlist.')
    } finally {
      state.action = ''
    }
  })

  const duplicatePlaylistRecord = $(async () => {
    const name = state.duplicateName.trim()
    if (!state.selectedId || !isManualPlaylistKind(state.selectedKind) || !name || state.action) return
    state.action = 'duplicate'
    state.error = ''
    state.notice = ''
    try {
      const duplicated = await duplicatePlaylist(state.selectedId, name)
      state.duplicateName = ''
      state.duplicating = false
      state.selectedId = duplicated.id
      state.selectedKind = 'manual'
      state.selectedName = duplicated.name
      state.renameName = duplicated.name
      state.notice = `Created ${duplicated.name}.`
      await playlistPager.value?.reload()
    } catch (error) {
      state.error = playlistErrorMessage(error, 'Jukebox could not duplicate that playlist.')
    } finally {
      state.action = ''
    }
  })

  const addCurrentTrack = $(async () => {
    const song = playbackSong(store.playback.current)
    if (!state.selectedId || !isManualPlaylistKind(state.selectedKind) || !song || state.action) return
    state.action = 'add'
    state.error = ''
    state.notice = ''
    try {
      exportPreview.value = undefined
      await addPlaylistEntries(state.selectedId, [song.id])
      state.notice = `Added ${song.title}.`
      await Promise.all([entryPager.value?.reload(), playlistPager.value?.reload()])
    } catch (error) {
      state.error = playlistErrorMessage(error, 'Jukebox could not add that track.')
    } finally {
      state.action = ''
    }
  })

  const removeEntry = $(async (entry: PlaylistEntry) => {
    if (!state.selectedId || !isManualPlaylistKind(state.selectedKind) || state.action) return
    state.action = `remove:${entry.id}`
    state.error = ''
    state.notice = ''
    try {
      exportPreview.value = undefined
      await removePlaylistEntries(state.selectedId, [entry.id])
      state.notice = entry.title ? `Removed ${entry.title}.` : 'Removed Jellyfin track.'
      await Promise.all([entryPager.value?.reload(), playlistPager.value?.reload()])
    } catch (error) {
      state.error = playlistErrorMessage(error, 'Jukebox could not remove that playlist entry.')
    } finally {
      state.action = ''
    }
  })

  const moveEntry = $(async (entry: PlaylistEntry, direction: PlaylistMoveDirection) => {
    if (!state.selectedId || !isManualPlaylistKind(state.selectedKind) || state.action) return
    state.action = `move:${entry.id}`
    state.error = ''
    state.notice = ''
    try {
      exportPreview.value = undefined
      const mutation = await movePlaylistEntry(state.selectedId, entry.id, direction)
      state.notice = mutation.affected
        ? `Moved ${entry.title || 'Jellyfin track'} ${direction}.`
        : `${entry.title || 'Jellyfin track'} is already at the ${direction === 'up' ? 'top' : 'bottom'}.`
      if (mutation.affected) await entryPager.value?.reload()
    } catch (error) {
      state.error = playlistErrorMessage(error, 'Jukebox could not reorder that playlist entry.')
    } finally {
      state.action = ''
    }
  })

  const playEntry = $(async (entry: PlaylistEntry) => {
    if (!isManualPlaylistKind(state.selectedKind) || state.selectedId !== entry.playlistId) return
    const playlistId = state.selectedId
    const label = state.selectedName
    const jellyfin = entry.sourceId !== LOCAL_SOURCE.id
    const savedSong = jellyfin ? playbackSong(remote.tracks.value[entry.songId]) : undefined
    state.error = ''
    state.notice = ''
    try {
      await storeActions.playSelection(
        $(async (signal: AbortSignal) => {
          const [plan, song] = await Promise.all([
            getPlaylistPlayback(playlistId, entry.id),
            jellyfin ? savedSong : resolvePlaybackTracks([entry.songId]).then((songs) => songs[0]),
          ])
          if (signal.aborted) return
          if (!song || plan.trackIds[plan.index] !== song.id)
            throw new Error('That playlist entry is no longer available.')
          return {
            trackIds: plan.trackIds,
            index: plan.index,
            song,
            source: { kind: 'playlist', label, continuationNotice: plan.limited ? { state: 'limit' } : undefined },
          }
        })
      )
    } catch (error) {
      state.error = playlistErrorMessage(error, 'Jukebox could not prepare that playlist for playback.')
    }
  })

  const previewPlaylistExport = $(async () => {
    const playlistId = state.selectedId
    if (!playlistId || !isManualPlaylistKind(state.selectedKind) || state.action) return
    exportPreview.value = undefined
    state.action = 'export-preview'
    state.error = ''
    state.notice = ''
    try {
      const summary = await previewM3uExport(playlistId)
      if (state.selectedId === playlistId) exportPreview.value = { playlistId, summary }
    } catch (error) {
      state.error = playlistErrorMessage(error, 'Jukebox could not prepare that export.')
    } finally {
      state.action = ''
    }
  })

  const exportPlaylistRecord = $(async () => {
    const preview = exportPreview.value
    if (!preview || state.selectedId !== preview.playlistId || state.action) return
    state.action = 'export'
    state.error = ''
    state.notice = ''
    try {
      const result = await pickM3uExport(preview.playlistId, preview.summary)
      if (!result) return
      exportPreview.value = undefined
      state.notice = `Exported ${result.exportedEntries} ${result.exportedEntries === 1 ? 'track' : 'tracks'}.`
    } catch (error) {
      exportPreview.value = undefined
      state.error = playlistErrorMessage(error, 'Jukebox could not export that playlist.')
    } finally {
      state.action = ''
    }
  })

  const busy = useComputed$(() => Boolean(state.action))
  const selectedStatus = useComputed$(() => entries.error || state.error)
  const showDetails = useComputed$(() =>
    Boolean(
      exportPreview.value ||
      state.editing ||
      state.duplicating ||
      state.confirmDelete ||
      selectedStatus.value ||
      state.notice
    )
  )

  return (
    <section class="desktop-page">
      <PageToolbar title="Playlists">
        <details class="page-toolbar-menu">
          <summary>New playlist</summary>
          <div class="page-toolbar-menu-options">
            <form preventdefault:submit onSubmit$={createPlaylistRecord} class="flex gap-2">
              <label class="sr-only" for="new-playlist-name">
                New playlist name
              </label>
              <input
                id="new-playlist-name"
                class={`${INPUT_CLASS} flex-1`}
                value={state.createName}
                maxLength={200}
                placeholder="New playlist"
                onInput$={(_, input) => (state.createName = input.value)}
              />
              <button class={BUTTON_CLASS} type="submit" disabled={!state.createName.trim() || busy.value}>
                Create
              </button>
            </form>
          </div>
        </details>
        <button class="page-toolbar-button" type="button" onClick$={beginSmartPlaylist} disabled={busy.value}>
          New smart playlist
        </button>
        <button
          class="page-toolbar-button"
          type="button"
          onClick$={beginM3uImport}
          disabled={busy.value || Boolean(state.importPreview)}
        >
          {state.action === 'import-picker' ? 'Opening…' : 'Import M3U playlist'}
        </button>
      </PageToolbar>
      <div class="grid min-h-0 flex-1 grid-cols-[minmax(180px,240px)_minmax(0,1fr)]">
        <aside class="playlist-index" aria-label="Playlists">
          {!state.selectedId &&
            !state.selectedBuiltIn &&
            !state.smartCreating &&
            !state.importPreview &&
            (state.error || state.notice) && (
              <p
                class="playlist-index-message"
                role={state.error ? 'alert' : 'status'}
                data-error={Boolean(state.error)}
              >
                {state.error || state.notice}
              </p>
            )}

          <details class="playlist-section playlist-built-ins" open>
            <summary class="playlist-section-summary">
              <span>Built-in playlists</span>
              <span class="playlist-section-chevron" aria-hidden="true">
                ›
              </span>
            </summary>
            <div aria-label="Built-in collections">
              {BUILT_IN_COLLECTIONS.map((collection) => {
                const selected = collection.kind === state.selectedBuiltIn
                return (
                  <button
                    key={collection.kind}
                    class="desktop-list-row playlist-index-row"
                    disabled={busy.value}
                    onClick$={() => selectBuiltIn(collection.kind)}
                    aria-current={selected ? 'page' : undefined}
                  >
                    {collection.label}
                  </button>
                )
              })}
            </div>
          </details>

          <div class="border-b border-gray-800 px-2 py-2">
            <input
              type="search"
              class={`${INPUT_CLASS} w-full`}
              aria-label="Search playlist names"
              placeholder="Search playlists"
              value={nameSearch.value}
              maxLength={LIBRARY_SEARCH_MAX_LENGTH}
              onInput$={(_, input) => (nameSearch.value = input.value)}
            />
          </div>

          <details
            class="playlist-section playlist-section-grow"
            style={{ '--playlist-index-content-height': `${Math.max(2, playlists.total) * PLAYLIST_ROW_HEIGHT}px` }}
            open
          >
            <summary class="playlist-section-summary">
              <span>Your playlists</span>
              <span class="playlist-section-count">{playlists.total.toLocaleString()}</span>
              <span class="playlist-section-chevron" aria-hidden="true">
                ›
              </span>
            </summary>
            <div class="relative min-h-0 flex-1">
              {playlists.status === 'ready' && playlists.total === 0 && (
                <p class="p-4 text-sm leading-relaxed text-slate-400">
                  {nameSearch.value || musicScope(store.musicSources).kind === 'selected'
                    ? 'No playlists match.'
                    : 'Create a playlist to collect tracks for later.'}
                </p>
              )}
              {playlists.error && (
                <p role="alert" class="m-3 border border-red-900 bg-red-950 p-3 text-sm text-red-200">
                  {playlists.error}
                </p>
              )}
              <VirtualList
                numItems={playlists.total}
                itemHeight={PLAYLIST_ROW_HEIGHT}
                onRangeChange={$((startIndex, endIndex) => playlistPager.value?.ensureRange(startIndex, endIndex))}
                renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
                  const playlist = playlistAt(playlists, index)
                  if (!playlist) return <div style={{ ...style, height: `${PLAYLIST_ROW_HEIGHT}px` }} />
                  const selected = playlist.id === state.selectedId
                  return (
                    <button
                      key={playlist.id}
                      class="desktop-list-row playlist-index-row"
                      style={{ ...style, height: `${PLAYLIST_ROW_HEIGHT}px` }}
                      onClick$={() => selectPlaylist(playlist)}
                      disabled={busy.value}
                      aria-label={playlist.kind === 'smart' ? playlist.name : `${playlist.name} ${playlist.entryCount}`}
                      aria-current={selected ? 'page' : undefined}
                    >
                      <span class="truncate">{playlist.name}</span>
                      <span class="flex shrink-0 items-center gap-2 text-xs tabular-nums text-slate-500">
                        {playlist.kind !== 'smart' && playlist.entryCount}
                        <MusicSourceIcon kind="local" />
                      </span>
                    </button>
                  )
                })}
              />
            </div>
          </details>
          <JellyfinPlaylistIndex
            search={nameSearch.value}
            selectedId={state.selectedId}
            disabled={busy.value}
            onSelect$={selectPlaylist}
          />
        </aside>

        <div class="flex min-h-0 min-w-0 flex-col">
          {state.importPreview ? (
            <M3uImportView
              preview={state.importPreview}
              onApplied$={m3uImportApplied}
              onBusyChange$={m3uImportBusyChanged}
              onDiscarded$={m3uImportDiscarded}
            />
          ) : state.selectedBuiltIn ? (
            <BuiltInCollectionView key={state.selectedBuiltIn} kind={state.selectedBuiltIn} />
          ) : state.smartCreating ? (
            <SmartPlaylistView
              onCreated$={smartPlaylistCreated}
              onUpdated$={smartPlaylistUpdated}
              onDeleted$={smartPlaylistDeleted}
            />
          ) : !state.selectedId ? (
            <div class="grid flex-1 place-items-center p-8 text-center text-sm text-slate-400">
              <div>
                <p class="text-base text-slate-300">Select a playlist</p>
                <p class="mt-2">Choose one from the list or create a new collection.</p>
              </div>
            </div>
          ) : state.selectedKind === 'jellyfin' ? (
            <JellyfinPlaylistView
              key={state.selectedId}
              playlist={{ id: state.selectedId, kind: 'jellyfin', name: state.selectedName }}
              onCopied$={jellyfinPlaylistCopied}
            />
          ) : state.selectedKind === 'smart' ? (
            <SmartPlaylistView
              playlistId={state.selectedId}
              onCreated$={smartPlaylistCreated}
              onUpdated$={smartPlaylistUpdated}
              onDeleted$={smartPlaylistDeleted}
            />
          ) : (
            <>
              <PageToolbar title={state.selectedName} secondary>
                <input
                  type="search"
                  class={`${INPUT_CLASS} playlist-track-search`}
                  aria-label="Search tracks in this playlist"
                  placeholder="Find saved tracks"
                  value={entrySearch.value}
                  maxLength={LIBRARY_SEARCH_MAX_LENGTH}
                  onInput$={(_, input) => (entrySearch.value = input.value)}
                />
                <span class="tabular-nums">
                  {entries.total} {entrySearch.value ? 'matches' : 'entries'}
                </span>
                <details class="page-toolbar-menu">
                  <summary>Actions</summary>
                  <div class="page-toolbar-menu-options">
                    <button
                      class={BUTTON_CLASS}
                      onClick$={addCurrentTrack}
                      disabled={store.playback.current?.state !== 'ready' || busy.value}
                      title={
                        store.playback.current?.state === 'ready'
                          ? `Add ${store.playback.current.song.title}`
                          : 'Play a track to add it'
                      }
                    >
                      Add current track
                    </button>
                    <button
                      class={BUTTON_CLASS}
                      onClick$={(_, button) => {
                        button.closest('details')?.removeAttribute('open')
                        void previewPlaylistExport()
                      }}
                      disabled={busy.value}
                    >
                      {state.action === 'export' ? 'Exporting…' : 'Export M3U8'}
                    </button>
                    <button
                      class={BUTTON_CLASS}
                      onClick$={() => {
                        state.renameName = state.selectedName
                        state.editing = !state.editing
                        state.duplicating = false
                        state.confirmDelete = false
                      }}
                      disabled={busy.value}
                    >
                      Rename
                    </button>
                    <button
                      class={BUTTON_CLASS}
                      onClick$={() => {
                        state.duplicateName = `${state.selectedName} copy`
                        state.duplicating = !state.duplicating
                        state.editing = false
                        state.confirmDelete = false
                      }}
                      disabled={busy.value}
                    >
                      Duplicate
                    </button>
                    <button
                      class={`${BUTTON_CLASS} border-red-900 text-red-300`}
                      onClick$={() => {
                        state.confirmDelete = !state.confirmDelete
                        state.editing = false
                        state.duplicating = false
                      }}
                      disabled={busy.value}
                    >
                      Delete
                    </button>
                  </div>
                </details>
              </PageToolbar>
              {showDetails.value && (
                <div class="playlist-detail-status">
                  {exportPreview.value && (
                    <div
                      ref={exportSummaryRef}
                      tabIndex={-1}
                      class="flex flex-wrap items-center gap-3 text-sm"
                      role="group"
                      aria-label="M3U8 export summary"
                    >
                      <p>
                        {exportPreview.value.summary.exportedEntries} local{' '}
                        {exportPreview.value.summary.exportedEntries === 1 ? 'track' : 'tracks'} will be exported.{' '}
                        {exportPreview.value.summary.skippedUnavailableEntries}{' '}
                        {exportPreview.value.summary.skippedUnavailableEntries === 1 ? 'entry' : 'entries'} will be
                        omitted.
                      </p>
                      <button
                        class={BUTTON_CLASS}
                        disabled={busy.value || exportPreview.value.summary.exportedEntries === 0}
                        onClick$={exportPlaylistRecord}
                      >
                        Choose export location
                      </button>
                      <button
                        class={BUTTON_CLASS}
                        disabled={busy.value}
                        onClick$={() => (exportPreview.value = undefined)}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {state.editing && (
                    <form preventdefault:submit onSubmit$={renamePlaylistRecord} class="mt-3 flex max-w-lg gap-2">
                      <label class="sr-only" for="rename-playlist">
                        Playlist name
                      </label>
                      <input
                        id="rename-playlist"
                        class={`${INPUT_CLASS} flex-1`}
                        value={state.renameName}
                        maxLength={200}
                        onInput$={(_, input) => (state.renameName = input.value)}
                      />
                      <button class={BUTTON_CLASS} type="submit" disabled={!state.renameName.trim() || busy.value}>
                        Save
                      </button>
                      <button
                        class={BUTTON_CLASS}
                        type="button"
                        onClick$={() => (state.editing = false)}
                        disabled={busy.value}
                      >
                        Cancel
                      </button>
                    </form>
                  )}

                  {state.duplicating && (
                    <form preventdefault:submit onSubmit$={duplicatePlaylistRecord} class="mt-3 flex max-w-lg gap-2">
                      <label class="sr-only" for="duplicate-playlist-name">
                        Duplicate playlist name
                      </label>
                      <input
                        id="duplicate-playlist-name"
                        class={`${INPUT_CLASS} flex-1`}
                        value={state.duplicateName}
                        maxLength={200}
                        onInput$={(_, input) => (state.duplicateName = input.value)}
                      />
                      <button class={BUTTON_CLASS} type="submit" disabled={!state.duplicateName.trim() || busy.value}>
                        Create copy
                      </button>
                      <button
                        class={BUTTON_CLASS}
                        type="button"
                        onClick$={() => (state.duplicating = false)}
                        disabled={busy.value}
                      >
                        Cancel
                      </button>
                    </form>
                  )}

                  {state.confirmDelete && (
                    <div class="mt-3 flex flex-wrap items-center gap-3 border border-red-900 bg-red-950 px-3 py-2 text-sm">
                      <span>Delete this playlist and its entries?</span>
                      <button
                        class={`${BUTTON_CLASS} border-red-600 text-red-200`}
                        onClick$={deletePlaylistRecord}
                        disabled={busy.value}
                      >
                        Confirm delete
                      </button>
                      <button class={BUTTON_CLASS} onClick$={() => (state.confirmDelete = false)} disabled={busy.value}>
                        Cancel
                      </button>
                    </div>
                  )}

                  {(selectedStatus.value || state.notice) && (
                    <div class="py-1 text-xs" aria-live="polite">
                      {selectedStatus.value ? (
                        <span role="alert" class="text-red-300">
                          {selectedStatus.value}
                        </span>
                      ) : (
                        <span class="text-slate-400">{state.notice}</span>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div
                class="grid grid-cols-[48px_minmax(0,1fr)_minmax(0,.8fr)_minmax(0,.8fr)_200px] border-b border-gray-700 text-xs text-slate-400"
                style={{ minHeight: '30px', paddingRight: 'var(--scrollbar-width)' }}
              >
                <span class="flex items-center px-2">#</span>
                <span class="flex items-center border-l border-gray-700 px-3">Title</span>
                <span class="flex items-center border-l border-gray-700 px-3">Artist</span>
                <span class="flex items-center border-l border-gray-700 px-3">Album</span>
                <span class="flex items-center border-l border-gray-700 px-3">Status / actions</span>
              </div>

              <div class="relative min-h-0 flex-1">
                {entries.status === 'ready' && entries.total === 0 && (
                  <div class="grid h-full place-items-center p-8 text-center text-sm text-slate-400">
                    <div>
                      <p class="text-slate-300">
                        {entrySearch.value ? 'No saved tracks match.' : 'This playlist is empty.'}
                      </p>
                      {!entrySearch.value && <p class="mt-2">Play a library track, then choose Add current track.</p>}
                    </div>
                  </div>
                )}
                <VirtualList
                  numItems={entries.total}
                  itemHeight={ENTRY_ROW_HEIGHT}
                  onRangeChange={$((start, end) => {
                    entryRange.value = { start, end }
                    return entryPager.value?.ensureRange(start, end)
                  })}
                  renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
                    const entry = playlistEntryAt(entries, index)
                    if (!entry) return <div class="bg-gray-900" style={{ ...style, height: `${ENTRY_ROW_HEIGHT}px` }} />
                    const jellyfin = entry.sourceId !== LOCAL_SOURCE.id
                    const track = jellyfin ? remote.tracks.value[entry.songId] : undefined
                    const song = playbackSong(track)
                    const available = jellyfin ? Boolean(song) : entry.availability === 'available'
                    const title = jellyfin ? song?.title || 'Jellyfin track' : entry.title
                    return (
                      <div
                        key={entry.id}
                        class="grid grid-cols-[48px_minmax(0,1fr)_minmax(0,.8fr)_minmax(0,.8fr)_200px] border-b border-gray-800 text-sm"
                        style={{ ...style, height: `${ENTRY_ROW_HEIGHT}px` }}
                      >
                        <span class="flex items-center justify-between gap-1 px-2 tabular-nums text-slate-500">
                          {index + 1}
                          <MusicSourceIcon kind={jellyfin ? 'jellyfin' : 'local'} />
                        </span>
                        <button
                          class="flex min-w-0 items-center border-l border-gray-800 px-3 text-left hover:bg-gray-800 disabled:cursor-not-allowed disabled:text-slate-500"
                          onClick$={() => playEntry(entry)}
                          disabled={!available}
                          aria-label={
                            available ? `Play ${title} by ${song?.artist || entry.artist || 'Unknown artist'}` : title
                          }
                        >
                          <span class="truncate">{title || '-'}</span>
                        </button>
                        <TrackMetadataCells
                          artist={song?.artist ?? entry.artist}
                          album={song?.album ?? entry.album}
                          song={song}
                        />
                        <span class="flex items-center justify-between gap-2 border-l border-gray-800 px-2">
                          {jellyfin ? (
                            <JellyfinTrackAvailability track={track} onRetry$={() => remote.retry(entry.songId)} />
                          ) : (
                            <span class={available ? 'text-slate-500' : 'text-amber-300'}>
                              {available ? 'Ready' : entry.availability === 'missing' ? 'Missing' : 'Offline'}
                            </span>
                          )}
                          <span class="flex items-center gap-2">
                            <button
                              class="px-1 py-2 text-xs text-slate-400 hover:text-white disabled:opacity-30"
                              onClick$={() => moveEntry(entry, 'up')}
                              disabled={busy.value || Boolean(entrySearch.value) || index === 0}
                              aria-label={`Move ${title} up`}
                            >
                              Up
                            </button>
                            <button
                              class="px-1 py-2 text-xs text-slate-400 hover:text-white disabled:opacity-30"
                              onClick$={() => moveEntry(entry, 'down')}
                              disabled={busy.value || Boolean(entrySearch.value) || index === entries.total - 1}
                              aria-label={`Move ${title} down`}
                            >
                              Down
                            </button>
                            <button
                              class="px-1 py-2 text-xs text-slate-400 hover:text-red-300 disabled:opacity-40"
                              onClick$={() => removeEntry(entry)}
                              disabled={busy.value}
                              aria-label={`Remove ${title} from ${state.selectedName}`}
                              title="Remove entry"
                            >
                              Remove
                            </button>
                          </span>
                        </span>
                      </div>
                    )
                  })}
                />
              </div>
              <p class="sr-only">
                Playlist entries load in pages of {PLAYLIST_ENTRY_PAGE_SIZE}; missing tracks remain visible but cannot
                be played.
              </p>
            </>
          )}
        </div>
      </div>
    </section>
  )
})

export const head: DocumentHead = {
  title: 'Playlists · Jukebox',
  meta: [
    {
      name: 'description',
      content: 'Create and manage local Jukebox playlists.',
    },
  ],
}
