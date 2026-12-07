import { $, useComputed$, useContext, useSignal, useVisibleTask$, type Signal } from '@builder.io/qwik'

import { jellyfinPlaylistMatches, playlistReadError } from '~/jellyfin/playlists'
import { StoreContext } from '~/routes/layout'
import {
  getJellyfinPlaylist,
  getJellyfinPlaylistFirstPage,
  getJellyfinPlaylistRows,
  getPlaylistMetadata,
  searchJellyfinPlaylistContents,
  type JellyfinItem,
  JELLYFIN_PLAYLIST_PAGE_SIZE,
  jellyfinBrowseCache,
  type JellyfinPlaylistEntry,
  type JellyfinPlaylistDetail,
  type JellyfinPlaylistSlice,
  type JellyfinPlaylistSummary,
} from '~/services/jellyfin'
import { normalizeCatalogSearch } from '~/services/library-search'

import { useDebouncedSearch } from './useLibrarySearch'

type PlaylistView =
  | { state: 'loading' | 'signIn' }
  | { state: 'error'; message: string }
  | ({ state: 'ready'; id: string; generation: number } & (
      | { kind: 'paged'; entries: JellyfinPlaylistEntry[]; pages: Partial<Record<number, JellyfinPlaylistSlice>> }
      | ({ kind: 'complete' } & JellyfinPlaylistDetail)
    ))

export function useJellyfinPlaylistRows(props: { playlist: JellyfinPlaylistSummary }, q: Signal<string>) {
  const store = useContext(StoreContext)
  const view = useSignal<PlaylistView>({ state: 'loading' })
  const request = useSignal(0)
  const viewport = useSignal({ start: 0, end: 0 })
  const rangeRequest = useSignal(0)
  const detailRead = useSignal<{ state: 'idle' | 'loading' } | { state: 'error'; message: string }>({ state: 'idle' })
  const rangeError = useSignal('')
  const preparing = useComputed$(() => detailRead.value.state === 'loading')
  const ready = useComputed$(() => {
    const current = view.value
    const connection = store.musicSources.jellyfin
    return current.state === 'ready' &&
      connection.state === 'ready' &&
      current.generation === connection.generation &&
      current.id === props.playlist.id
      ? current
      : undefined
  })
  const detail = useComputed$(() => (ready.value?.kind === 'complete' ? ready.value : undefined))
  const query = useDebouncedSearch(q)
  const retry = useSignal(0)
  const matches = useSignal<{ q: string; positions: number[]; error?: string }>()
  const filteredTracks = useSignal<Record<string, JellyfinItem | null>>({})
  const loadingMatches = useSignal(false)
  const positions = useComputed$(() => {
    if (!query.value) return undefined
    if (detail.value) return jellyfinPlaylistMatches(detail.value, query.value)
    return matches.value?.q === query.value ? matches.value.positions : undefined
  })
  const searchError = useComputed$(() => (matches.value?.q === query.value ? matches.value?.error : undefined))
  const searching = useComputed$(
    () =>
      normalizeCatalogSearch(q.value) !== query.value ||
      Boolean(query.value && ready.value && (positions.value === undefined || loadingMatches.value))
  )
  const retrySearch = $(() => {
    retry.value++
  })

  const ensureDetail = $(async () => {
    const current = ready.value
    if (!current || current.kind === 'complete') return current
    const version = request.value
    detailRead.value = { state: 'loading' }
    try {
      const snapshot = await getJellyfinPlaylist(current.id)
      if (request.value !== version || !ready.value || ready.value.id !== current.id) return
      view.value = { state: 'ready', id: current.id, generation: current.generation, kind: 'complete', ...snapshot }
      rangeError.value = ''
      detailRead.value = { state: 'idle' }
      return snapshot
    } catch (error) {
      if (version === request.value)
        detailRead.value = { state: 'error', message: playlistReadError(error, 'read the full playlist') }
    }
  })

  const loadRange = $(async (start: number, end: number) => {
    viewport.value = { start, end }
    const current = ready.value
    if (!current || current.kind === 'complete') return
    const version = request.value
    const range = ++rangeRequest.value
    loadingMatches.value = false
    if (query.value) {
      const hits = positions.value
      if (!hits) return
      const ids = new Set<string>()
      for (const position of hits.slice(start, end + 1)) {
        const entry = current.entries[position]
        if (
          entry?.state === 'playable' &&
          !current.pages[position - (position % JELLYFIN_PLAYLIST_PAGE_SIZE)]?.tracks[entry.trackId]
        )
          ids.add(entry.trackId)
      }
      rangeError.value = ''
      try {
        const tracks: Record<string, JellyfinItem | null> = {}
        const missing: string[] = []
        for (const id of ids) {
          if (Object.hasOwn(filteredTracks.value, id)) tracks[id] = filteredTracks.value[id]
          else missing.push(id)
        }
        loadingMatches.value = missing.length > 0
        for (let i = 0; i < missing.length; i += JELLYFIN_PLAYLIST_PAGE_SIZE) {
          const batch = missing.slice(i, i + JELLYFIN_PLAYLIST_PAGE_SIZE)
          const found = await getPlaylistMetadata(current.id, batch)
          if (range !== rangeRequest.value || version !== request.value) return
          for (const id of batch) tracks[id] = found[id] ?? null
        }
        filteredTracks.value = tracks
      } catch (error) {
        if (range === rangeRequest.value && version === request.value)
          rangeError.value = playlistReadError(error, 'load these tracks')
      } finally {
        if (range === rangeRequest.value && version === request.value) loadingMatches.value = false
      }
      return
    }
    const pages: Record<number, JellyfinPlaylistSlice> = {}
    const offsets = []
    for (
      let offset = start - (start % JELLYFIN_PLAYLIST_PAGE_SIZE);
      offset <= end && offset < current.entries.length;
      offset += JELLYFIN_PLAYLIST_PAGE_SIZE
    )
      offsets.push(offset)
    rangeError.value = ''
    if (offsets.every((offset) => current.pages[offset])) return
    try {
      await Promise.all(
        offsets.map(async (offset) => {
          pages[offset] = current.pages[offset] ?? (await getJellyfinPlaylistRows(current.id, offset, current.entries))
        })
      )
      if (version === request.value && range === rangeRequest.value && ready.value && !detail.value)
        view.value = { ...current, pages: { 0: current.pages[0], ...pages } }
    } catch (error) {
      if (version === request.value && range === rangeRequest.value && ready.value && !detail.value)
        rangeError.value = playlistReadError(error, 'load these tracks')
    }
  })

  const readFirst = $(async (refresh: boolean) => {
    const connection = store.musicSources.jellyfin
    const id = props.playlist.id
    const version = ++request.value
    matches.value = undefined
    loadingMatches.value = false
    filteredTracks.value = {}
    rangeError.value = ''
    detailRead.value = { state: 'idle' }
    if (refresh) jellyfinBrowseCache.clearPlaylistRows(id)
    else viewport.value = { start: 0, end: 0 }
    if (connection.state === 'disconnected') {
      view.value = { state: 'signIn' }
      return
    }
    if (connection.state === 'unavailable') {
      view.value = { state: 'error', message: connection.message }
      return
    }
    const retained = refresh && ready.value
    if (!retained) view.value = { state: 'loading' }
    if (connection.state !== 'ready') return
    const current = () =>
      request.value === version &&
      props.playlist.id === id &&
      store.musicSources.jellyfin.generation === connection.generation
    try {
      const first = await getJellyfinPlaylistFirstPage(id)
      if (!current()) return
      const base = { state: 'ready' as const, generation: connection.generation, id }
      if (first.kind === 'complete') {
        view.value = { ...base, kind: 'complete', ...first.detail }
        return true
      } else {
        if (!first.order || first.order.length !== first.total) throw new Error('The playlist order could not be read.')
        const { order, ...page } = first
        view.value = { ...base, kind: 'paged', entries: order, pages: { 0: page } }
        if (refresh) await loadRange(viewport.value.start, viewport.value.end)
        return current()
      }
    } catch (error) {
      if (!current()) return
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      const message = playlistReadError(error, 'load this playlist')
      if (!(retained && code === 'unavailable'))
        view.value = code === 'disconnected' || code === 'expired' ? { state: 'signIn' } : { state: 'error', message }
      if (refresh) throw new Error(message)
    }
  })

  useVisibleTask$(async ({ track, cleanup }) => {
    const search = track(() => query.value)
    const id = track(() => (ready.value?.kind === 'paged' ? ready.value.id : ''))
    const revision = track(() => store.jellyfinCatalogRefreshKey)
    track(() => retry.value)
    track(() => request.value)
    let current = true
    cleanup(() => {
      current = false
    })
    matches.value = undefined
    loadingMatches.value = false
    rangeRequest.value++
    if (!search || !id) return
    try {
      const hits = await searchJellyfinPlaylistContents(search, id, undefined, revision)
      if (!current || query.value !== search || ready.value?.id !== id) return
      const ids = new Set(hits.trackIds)
      if (hits.incomplete && ready.value.kind === 'paged') {
        // Rows already loaded from this playlist remain searchable while the catalog builds.
        const tracks: Record<string, JellyfinItem> = {}
        for (const page of Object.values(ready.value.pages)) Object.assign(tracks, page?.tracks)
        for (const position of jellyfinPlaylistMatches({ entries: ready.value.entries, tracks }, search)) {
          const entry = ready.value.entries[position]
          if (entry.state === 'playable') ids.add(entry.trackId)
        }
      }
      const positions = ready.value.entries.flatMap((entry, index) =>
        entry.state === 'playable' && ids.has(entry.trackId) ? [index] : []
      )
      matches.value = {
        q: search,
        positions,
        error: hits.incomplete ? 'Some playlist tracks could not be searched.' : undefined,
      }
      await loadRange(viewport.value.start, viewport.value.end)
    } catch (error) {
      if (current) matches.value = { q: search, positions: [], error: playlistReadError(error, 'search this playlist') }
    }
  })
  const count = useComputed$(() => (query.value ? (positions.value?.length ?? 0) : (ready.value?.entries.length ?? 0)))
  const retryRange = $(() => loadRange(viewport.value.start, viewport.value.end))
  return {
    view,
    request,
    ready,
    detail,
    preparing,
    detailRead,
    rangeError,
    retryRange,
    readFirst,
    loadRange,
    ensureDetail,
    positions,
    filteredTracks,
    searching,
    searchError,
    retrySearch,
    count,
  }
}
