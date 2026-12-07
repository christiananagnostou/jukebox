import {
  $,
  component$,
  noSerialize,
  useComputed$,
  useContext,
  useContextProvider,
  type QRL,
  useSignal,
  useStore,
  useTask$,
  useVisibleTask$,
  type NoSerialize,
} from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import type { ListItemStyle } from '~/App'
import { JellyfinTrackAvailability } from '~/components/library/JellyfinTrackAvailability'
import { SongRow } from '~/components/library/SongRow'
import { SongTable } from '~/components/library/SongTable'
import { BUILT_IN_COLLECTIONS } from '~/components/playlists/built-in-collections'
import BuiltInCollectionView from '~/components/playlists/BuiltInCollectionView'
import JellyfinPlaylistView from '~/components/playlists/JellyfinPlaylistView'
import M3uImportView from '~/components/playlists/M3uImportView'
import NewPlaylistView from '~/components/playlists/NewPlaylistView'
import PlaylistEntryActions from '~/components/playlists/PlaylistEntryActions'
import PlaylistIndex from '~/components/playlists/PlaylistIndex'
import PlaylistTrackSearch, { FindLibraryTerm } from '~/components/playlists/PlaylistTrackSearch'
import SmartPlaylistView from '~/components/playlists/SmartPlaylistView'
import {
  PLAYLIST_BUTTON_CLASS as BUTTON_CLASS,
  PLAYLIST_FORM_CONTROL_CLASS as INPUT_CLASS,
} from '~/components/playlists/styles'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { SearchField } from '~/components/Shared/SearchField'
import { SidebarChevron } from '~/components/Shared/SidebarChevron'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { RefreshIcon } from '~/components/svg/RefreshIcon'
import { useBrowseHistory } from '~/hooks/useBrowseHistory'
import { useJellyfinTrackMetadata } from '~/hooks/useJellyfinTrackMetadata'
import { useDebouncedSearch } from '~/hooks/useLibrarySearch'
import { usePlaylistCatalog } from '~/hooks/usePlaylistCatalog'
import { PlaylistRefreshContext } from '~/hooks/usePlaylistRefresh'
import { jellyfinBrowseCache, type JellyfinPlaylistSummary } from '~/services/jellyfin'
import { type BuiltInCollectionKind, resolvePlaybackTracks } from '~/services/library-client'
import { normalizeCatalogSearch } from '~/services/library-search'
import {
  pickM3uExport,
  pickM3uImport,
  previewM3uExport,
  type M3uExportResult,
  type M3uImportPreview,
  type M3uImportResult,
} from '~/services/m3u-client'
import { LOCAL_SOURCE, musicScope } from '~/services/music-sources'
import { isPlayingPlaylistEntry, playbackSong } from '~/services/playback-view'
import {
  addPlaylistEntries,
  createPlaylist,
  deletePlaylist,
  duplicatePlaylist,
  getPlaylistPlayback,
  isManualPlaylistKind,
  type PlaylistCatalogState,
  type PlaylistEntry,
  playlistEntryAt,
  PlaylistEntryPager,
  PLAYLIST_ENTRY_PAGE_SIZE,
  playlistErrorMessage,
  type PlaylistSummary,
  removePlaylistEntries,
  renamePlaylist,
  movePlaylistEntry,
  type PlaylistMoveDirection,
} from '~/services/playlist-client'

import { StoreActionsContext, StoreContext } from '../layout'

type PlaylistLocation =
  | { kind: 'create'; id: 'manual' | 'smart' }
  | { kind: 'builtIn'; id: BuiltInCollectionKind }
  | { kind: PlaylistSummary['kind'] | 'jellyfin'; id: string; name?: string }

function rememberPlaylist(next: PlaylistLocation | null, replace = false) {
  const previous = history.state?.jukeboxPlaylist as PlaylistLocation | undefined
  if (!replace && next?.kind === previous?.kind && next?.id === previous?.id) return
  history[replace ? 'replaceState' : 'pushState'](
    { ...history.state, jukeboxPlaylist: next, jukeboxPlaylistFilter: '', jukeboxCatalog: undefined },
    ''
  )
}

function catalogState<Item>(): PlaylistCatalogState<Item> {
  return { error: '', pages: {}, status: 'loading', total: 0 }
}

export default component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const catalog = usePlaylistCatalog()
  const root = useBrowseHistory('/playlists/')
  const detailRefresh = useSignal<QRL<() => Promise<void>>>()
  useContextProvider(PlaylistRefreshContext, detailRefresh)
  const refreshState = useSignal<'idle' | 'busy' | 'done' | 'failed'>('idle')
  const refreshError = useSignal('')
  const entries = useStore(catalogState<PlaylistEntry>())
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
  const entrySearch = useSignal('')
  const entryQuery = useDebouncedSearch(entrySearch)
  const exportSummaryRef = useSignal<HTMLElement>()
  const exportPreview = useSignal<{ playlistId: string; summary: M3uExportResult }>()
  const state = useStore({
    action: '',
    confirmDelete: false,
    duplicateName: '',
    duplicating: false,
    editing: false,
    managingEntries: false,
    error: '',
    importPreview: null as M3uImportPreview | null,
    notice: '',
    renameName: '',
    selectedBuiltIn: '' as '' | BuiltInCollectionKind,
    selectedId: '',
    selectedKind: '' as '' | PlaylistSummary['kind'] | 'jellyfin',
    selectedGeneration: -1,
    selectedName: '',
    creating: '' as '' | 'manual' | 'smart',
  })

  useVisibleTask$(({ cleanup }) => {
    const entriesController = new PlaylistEntryPager(entries)
    entryPager.value = noSerialize(entriesController)

    cleanup(() => {
      entriesController.dispose()
      entryPager.value = undefined
    })
  })

  useTask$(({ track }) => {
    const controller = track(() => entryPager.value)
    const selectedId = track(() => state.selectedId)
    const selectedBuiltIn = track(() => state.selectedBuiltIn)
    const selectedKind = track(() => state.selectedKind)
    const creating = track(() => state.creating)
    const importToken = track(() => state.importPreview?.token || '')
    state.confirmDelete = false
    state.duplicating = false
    state.editing = false
    exportPreview.value = undefined
    entryRange.value = { start: 0, end: 0 }
    if (selectedBuiltIn || creating || importToken || selectedKind === 'smart') {
      controller?.clear()
    } else if (!selectedId || !isManualPlaylistKind(selectedKind)) {
      controller?.clear()
    }
  })

  useTask$(({ track }) => {
    const controller = track(() => entryPager.value)
    const id = track(() => state.selectedId)
    const kind = track(() => state.selectedKind)
    const q = track(() => entryQuery.value)
    const connection = track(() => store.musicSources.jellyfin)
    if (!controller || !id || kind !== 'manual') return
    if (!q) {
      void controller.reset(id)
      return
    }
    const jellyfinSources = connection.state === 'ready' ? connection.sources.map((source) => source.id) : []
    void controller.reset(id, { q, jellyfinSources })
  })

  useVisibleTask$(({ track }) => {
    track(() => exportSummaryRef.value)?.focus()
  })

  const showPlaylist = $((target?: PlaylistLocation | null, name?: string) => {
    entrySearch.value = history.state?.jukeboxPlaylistFilter || ''
    state.error = ''
    state.notice = ''
    state.duplicating = false
    state.importPreview = null
    state.creating = target?.kind === 'create' ? target.id : ''
    state.managingEntries = false
    state.selectedBuiltIn = target?.kind === 'builtIn' ? target.id : ''
    const playlist = target && target.kind !== 'builtIn' && target.kind !== 'create' ? target : undefined
    state.selectedId = playlist?.id ?? ''
    state.selectedKind = playlist?.kind ?? ''
    state.selectedGeneration = store.musicSources.jellyfin.generation
    state.selectedName = name ?? playlist?.name ?? (playlist?.kind === 'jellyfin' ? 'Jellyfin playlist' : '')
    state.renameName = state.selectedName
  })
  useVisibleTask$(({ track }) => {
    const term = track(() => entrySearch.value)
    const id = track(() => state.selectedId || state.selectedBuiltIn)
    if (id && history.state?.jukeboxPlaylist?.id === id && term !== (history.state.jukeboxPlaylistFilter || ''))
      history.replaceState({ ...history.state, jukeboxPlaylistFilter: term }, '')
  })
  const selectPlaylist = $(
    async (playlist: Pick<PlaylistSummary | JellyfinPlaylistSummary, 'id' | 'kind' | 'name'>, replace = false) => {
      const target = {
        kind: playlist.kind,
        id: playlist.id,
        name: playlist.kind === 'jellyfin' ? undefined : playlist.name,
      }
      rememberPlaylist(target, replace)
      await showPlaylist(target, playlist.name)
    }
  )
  useVisibleTask$(
    ({ cleanup }) => {
      const restore = () => {
        if (window.location.pathname.replace(/\/$/, '') !== '/playlists') return
        const target = history.state?.jukeboxPlaylist as PlaylistLocation | undefined
        void showPlaylist(target)
      }
      restore()
      window.addEventListener('popstate', restore)
      cleanup(() => window.removeEventListener('popstate', restore))
    },
    { strategy: 'document-ready' }
  )

  useTask$(({ track }) => {
    const kind = track(() => state.selectedKind)
    const access = track(() => catalog.access.value)
    const generation = track(() => store.musicSources.jellyfin.generation)
    if (kind === 'jellyfin' && (access === 'hidden' || generation !== state.selectedGeneration)) {
      state.selectedId = ''
      state.selectedKind = ''
      state.selectedName = ''
    }
  })

  const serverPlaylistName = useComputed$(() => {
    if (state.selectedKind === 'jellyfin' && catalog.serverVisible.value && catalog.server.status === 'ready') {
      const id = state.selectedId
      const indexed = jellyfinBrowseCache.playlistName(id)
      if (indexed) return indexed
      for (const page of Object.values(catalog.server.pages)) {
        const row = page.find((playlist) => playlist.id === id)
        if (row) return row.name
      }
    }
    return state.selectedName
  })

  const jellyfinPlaylistRenamed = $(async (id: string, name: string) => {
    if (state.selectedId === id && state.selectedKind === 'jellyfin') state.selectedName = name
    await catalog.reloadServer()
  })

  const jellyfinPlaylistCopied = $(async (playlist: PlaylistSummary, copiedFrom: string) => {
    void catalog.reloadSaved()
    if (state.selectedKind !== 'jellyfin' || state.selectedId !== copiedFrom) return
    await selectPlaylist(playlist)
    state.notice = `Copied ${playlist.entryCount} ${playlist.entryCount === 1 ? 'track' : 'tracks'} from Jellyfin.`
  })

  const selectBuiltIn = $((id: BuiltInCollectionKind) => {
    const target = { kind: 'builtIn' as const, id }
    rememberPlaylist(target)
    return showPlaylist(target)
  })

  const beginPlaylist = $((kind: 'manual' | 'smart') => {
    if (state.action || state.creating === kind) return
    const target = { kind: 'create' as const, id: kind }
    rememberPlaylist(target)
    return showPlaylist(target)
  })

  const playlistCreated = $(async (playlist: PlaylistSummary) => {
    const draft = history.state?.jukeboxPlaylist as PlaylistLocation | undefined
    if (
      draft?.kind === 'create' &&
      draft.id === playlist.kind &&
      window.location.pathname.replace(/\/$/, '') === '/playlists'
    ) {
      await selectPlaylist(playlist, true)
      state.notice = `Created ${playlist.name}.`
    }
    await catalog.reloadSaved()
  })

  const smartPlaylistUpdated = $(async (playlist: PlaylistSummary) => {
    if (!state.creating && state.selectedId === playlist.id) {
      state.selectedName = playlist.name
      state.notice = `Updated ${playlist.name}.`
    }
    await catalog.reloadSaved()
  })

  const smartPlaylistDeleted = $(async (id: string) => {
    if (state.selectedId === id && !state.creating) {
      const deletedName = state.selectedName
      rememberPlaylist(null, true)
      state.selectedId = ''
      state.selectedKind = ''
      state.selectedName = ''
      state.notice = `Deleted ${deletedName}.`
    }
    await catalog.reloadSaved()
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
      state.creating = ''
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
    state.creating = ''
    await selectPlaylist(result.playlist)
    state.notice = `Imported ${result.playlist.entryCount} ${result.playlist.entryCount === 1 ? 'track' : 'tracks'}${
      result.skippedEntries ? ` and skipped ${result.skippedEntries}` : ''
    }.`
    await catalog.reloadSaved()
  })

  const m3uImportDiscarded = $(() => {
    state.importPreview = null
    state.notice = 'Playlist import discarded.'
  })

  const createPlaylistRecord = $(async (name: string) => {
    if (!name || state.action || state.creating !== 'manual') return
    state.action = 'create'
    state.error = ''
    try {
      await playlistCreated(await createPlaylist(name))
    } catch (error) {
      if (state.creating === 'manual')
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
      await catalog.reloadSaved()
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
      rememberPlaylist(null, true)
      state.selectedId = ''
      state.selectedKind = ''
      state.selectedName = ''
      state.renameName = ''
      state.confirmDelete = false
      state.notice = `Deleted ${deletedName}.`
      await catalog.reloadSaved()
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
      await selectPlaylist(duplicated)
      state.notice = `Created ${duplicated.name}.`
      await catalog.reloadSaved()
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
      await Promise.all([entryPager.value?.reload(), catalog.reloadSaved()])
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
      await Promise.all([entryPager.value?.reload(), catalog.reloadSaved()])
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
            source: {
              kind: 'playlist',
              label,
              playlistEntries: { playlistId, ids: plan.entryIds },
              continuationNotice: plan.limited ? { state: 'limit' } : undefined,
            },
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
  const refresh = $(async () => {
    if (refreshState.value === 'busy') return
    refreshState.value = 'busy'
    refreshError.value = ''
    try {
      await Promise.all([
        catalog.refresh(),
        state.selectedKind === 'manual' ? entryPager.value?.reload() : detailRefresh.value?.(),
      ])
      if (catalog.saved.error || catalog.serverError.value || catalog.access.value === 'checking') {
        refreshState.value = 'idle'
        return
      }
      if (state.selectedKind === 'manual' && entries.error) throw new Error(entries.error)
      refreshState.value = 'done'
    } catch (error) {
      refreshState.value = 'failed'
      refreshError.value = error instanceof Error ? error.message : 'Could not refresh playlists.'
    }
  })
  useVisibleTask$(({ track, cleanup }) => {
    if (track(() => refreshState.value) !== 'done') return
    const timer = setTimeout(() => {
      refreshState.value = 'idle'
    }, 3500)
    cleanup(() => clearTimeout(timer))
  })
  const visibleBuiltIns = useComputed$(() => {
    const term = store.catalogSearch.toLowerCase()
    return BUILT_IN_COLLECTIONS.filter(
      (collection) =>
        !term || collection.label.toLowerCase().includes(term) || catalog.saved.metadata?.[collection.kind]
    )
  })
  const selectedStatus = useComputed$(() => entries.error || state.error)
  const playlistCount = useComputed$(
    () => catalog.total.value + (store.catalogSearch ? visibleBuiltIns.value.length : 0)
  )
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
    <section class="desktop-page" ref={root}>
      <PageToolbar
        title="Playlists"
        items={
          playlistCount.value ||
          (!catalog.pending.value &&
            !catalog.saved.error &&
            !catalog.serverError.value &&
            catalog.access.value !== 'signIn')
            ? { count: playlistCount.value, unit: 'playlist' }
            : undefined
        }
      />
      <div class="grid min-h-0 flex-1 grid-cols-[minmax(180px,240px)_minmax(0,1fr)]">
        <aside class="playlist-index" aria-label="Playlists">
          {!state.selectedId &&
            !state.selectedBuiltIn &&
            !state.creating &&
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

          <details class="sidebar-disclosure playlist-built-ins" open hidden={!visibleBuiltIns.value.length}>
            <summary class="sidebar-disclosure-summary">
              <span>Built-in playlists</span>
              <SidebarChevron />
            </summary>
            <div aria-label="Built-in collections">
              {visibleBuiltIns.value.map((collection) => {
                const selected = collection.kind === state.selectedBuiltIn
                const count = catalog.saved.metadata?.[collection.kind]
                return (
                  <button
                    key={collection.kind}
                    data-browse-item={collection.kind}
                    class="desktop-list-row playlist-index-row"
                    disabled={busy.value}
                    onClick$={() => selectBuiltIn(collection.kind)}
                    aria-current={selected ? 'page' : undefined}
                  >
                    <span>{collection.label}</span>
                    {Boolean(count) && (
                      <span class="playlist-row-meta">
                        {count} matching {count === 1 ? 'track' : 'tracks'}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          </details>

          <PlaylistIndex
            catalog={catalog}
            refreshing={refreshState.value === 'busy'}
            selectedId={state.selectedId}
            filtered={musicScope(store.musicSources).kind === 'selected'}
            disabled={busy.value}
            onSelect$={selectPlaylist}
          >
            <button
              q:slot="refresh"
              type="button"
              class="sidebar-icon-action playlist-refresh"
              aria-label="Refresh playlists"
              title="Refresh playlist list and tracks"
              aria-busy={refreshState.value === 'busy'}
              disabled={busy.value || refreshState.value === 'busy'}
              onClick$={refresh}
            >
              <RefreshIcon done={refreshState.value === 'done'} />
            </button>
            <div q:slot="feedback" class="playlist-refresh-feedback">
              <span class="playlist-refresh-status" aria-live="polite">
                {refreshState.value === 'busy'
                  ? 'Refreshing playlists…'
                  : refreshState.value === 'done'
                    ? 'Playlists refreshed'
                    : ''}
              </span>
              {refreshState.value === 'failed' && (
                <span class="playlist-index-message" data-error="true" role="alert">
                  {refreshError.value}
                </span>
              )}
            </div>
          </PlaylistIndex>
          <div class="library-search-footer">
            <SearchField
              value={catalog.search.value}
              onChange$={catalog.setTerm}
              pending={catalog.pending.value}
              secondary={Boolean(state.selectedId || state.selectedBuiltIn)}
              label="Search playlists and their tracks"
              placeholder="Search playlists and their tracks"
              clearLabel="Clear library search"
            />
          </div>
          <div class="playlist-create-tools" role="group" aria-label="Playlist tools">
            <button
              class="page-toolbar-button"
              type="button"
              aria-current={state.creating === 'manual' ? 'page' : undefined}
              onClick$={() => beginPlaylist('manual')}
              disabled={busy.value}
            >
              <NavigationIcon name="playlist" />
              New playlist
            </button>
            <button
              class="page-toolbar-button"
              type="button"
              aria-current={state.creating === 'smart' ? 'page' : undefined}
              onClick$={() => beginPlaylist('smart')}
              disabled={busy.value}
            >
              <NavigationIcon name="songs" />
              New smart playlist
            </button>
            <button
              class="page-toolbar-button"
              type="button"
              onClick$={beginM3uImport}
              disabled={busy.value || Boolean(state.importPreview)}
            >
              <NavigationIcon name="import" />
              {state.action === 'import-picker' ? 'Opening…' : 'Import M3U playlist'}
            </button>
          </div>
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
            <BuiltInCollectionView key={state.selectedBuiltIn} kind={state.selectedBuiltIn} search={entrySearch} />
          ) : state.creating === 'manual' ? (
            <NewPlaylistView
              error={state.error}
              busy={busy.value}
              onCreate$={createPlaylistRecord}
              onCancel$={() => history.back()}
            />
          ) : state.creating === 'smart' ? (
            <SmartPlaylistView
              search={entrySearch}
              key="new-smart"
              onCreated$={playlistCreated}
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
              search={entrySearch}
              playlist={{ id: state.selectedId, kind: 'jellyfin', name: serverPlaylistName.value }}
              onCopied$={jellyfinPlaylistCopied}
              onRenamed$={jellyfinPlaylistRenamed}
            />
          ) : state.selectedKind === 'smart' ? (
            <SmartPlaylistView
              key={state.selectedId}
              playlistId={state.selectedId}
              search={entrySearch}
              onCreated$={playlistCreated}
              onUpdated$={smartPlaylistUpdated}
              onDeleted$={smartPlaylistDeleted}
            />
          ) : (
            <>
              <PageToolbar
                title={state.selectedName}
                secondary
                items={
                  entries.status === 'ready' || entries.total
                    ? { count: entries.total, unit: entrySearch.value.trim() ? 'match' : 'entry' }
                    : undefined
                }
              >
                <FindLibraryTerm search={entrySearch} />
                <button
                  type="button"
                  class="page-toolbar-button"
                  aria-pressed={state.managingEntries}
                  onClick$={() => {
                    state.managingEntries = !state.managingEntries
                  }}
                >
                  {state.managingEntries ? 'Done editing' : 'Edit entries'}
                </button>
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

              <div class="relative flex min-h-0 flex-1 flex-col">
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
                <SongTable
                  count={entries.total}
                  label={state.selectedName}
                  collectionColumn={state.managingEntries ? 'manage' : undefined}
                  onRangeChange={$((start, end) => {
                    entryRange.value = { start, end }
                    return entryPager.value?.ensureRange(start, end)
                  })}
                  renderItem={component$(({ index, style }: { index: number; style: ListItemStyle }) => {
                    const entry = playlistEntryAt(entries, index)
                    if (!entry) return null
                    const jellyfin = entry.sourceId !== LOCAL_SOURCE.id
                    const track = jellyfin ? remote.tracks.value[entry.songId] : undefined
                    const song = playbackSong(track)
                    const available = jellyfin ? Boolean(song) : entry.availability === 'available'
                    const title = jellyfin ? song?.title || 'Jellyfin track' : entry.title
                    return (
                      <SongRow
                        key={entry.id}
                        index={index}
                        style={style}
                        song={song ?? { ...entry, id: entry.songId, title }}
                        disabled={!available}
                        playing={isPlayingPlaylistEntry(store.playback, state.selectedId, entry.id, entry.songId)}
                        onPlay$={$(() => playEntry(entry))}
                        onQueue$={$(async () => {
                          try {
                            const resolved = song ?? (await resolvePlaybackTracks([entry.songId]))[0]
                            if (!resolved) throw new Error('That track is unavailable.')
                            await storeActions.enqueueSong(resolved)
                          } catch (error) {
                            state.error = playlistErrorMessage(error, 'Could not add this track to the queue.')
                          }
                        })}
                      >
                        {jellyfin && !available && (
                          <span q:slot="status">
                            <JellyfinTrackAvailability track={track} onRetry$={() => remote.retry(entry.songId)} />
                          </span>
                        )}
                        {!jellyfin && !available && (
                          <span q:slot="status">{entry.availability === 'missing' ? 'Missing' : 'Offline'}</span>
                        )}
                        <PlaylistEntryActions
                          title={title}
                          playlist={state.selectedName}
                          disabled={busy.value}
                          canMoveUp={!entrySearch.value.trim() && index > 0}
                          canMoveDown={!entrySearch.value.trim() && index < entries.total - 1}
                          onMove$={(direction) => moveEntry(entry, direction)}
                          onRemove$={() => removeEntry(entry)}
                        />
                      </SongRow>
                    )
                  })}
                />
              </div>
              <PlaylistTrackSearch
                search={entrySearch}
                pending={entries.status === 'loading' || normalizeCatalogSearch(entrySearch.value) !== entryQuery.value}
              />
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
      content: 'Browse, play, and manage playlists across your music sources.',
    },
  ],
}
