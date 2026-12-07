import { $, useComputed$, useContext, useSignal, useVisibleTask$, type Signal } from '@builder.io/qwik'

import { jellyfinPlaylistMatches } from '~/jellyfin/playlists'
import { StoreContext } from '~/routes/layout'
import {
  getJellyfinPlaylist,
  getJellyfinPlaylistPage,
  JELLYFIN_PLAYLIST_PAGE_SIZE,
  jellyfinBrowseCache,
  jellyfinError,
  type JellyfinPlaylistDetail,
  type JellyfinPlaylistSlice,
  type JellyfinPlaylistSummary,
} from '~/services/jellyfin'
import { LIBRARY_SEARCH_DELAY_MS } from '~/services/library-search'

type PlaylistView =
  | { state: 'loading' | 'signIn' }
  | { state: 'error'; message: string }
  | {
      state: 'ready'
      id: string
      generation: number
      total: number
      pages: Record<number, JellyfinPlaylistSlice>
      detail?: JellyfinPlaylistDetail
    }

export function useJellyfinPlaylistRows(
  props: { playlist: JellyfinPlaylistSummary },
  q: Signal<string>,
  playbackError: Signal<string>
) {
  const store = useContext(StoreContext)
  const view = useSignal<PlaylistView>({ state: 'loading' })
  const request = useSignal(0)
  const viewport = useSignal({ start: 0, end: 0 })
  const rangeRequest = useSignal(0)
  const preparing = useSignal(false)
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
  const detail = useComputed$(() => ready.value?.detail)

  const ensureDetail = $(async () => {
    const current = ready.value
    if (!current || current.detail) return current?.detail
    const version = request.value
    playbackError.value = ''
    preparing.value = true
    try {
      const snapshot = await getJellyfinPlaylist(current.id)
      if (request.value !== version || !ready.value || ready.value.id !== current.id) return
      view.value = { ...current, total: snapshot.entries.length, pages: {}, detail: snapshot }
      return snapshot
    } catch (error) {
      if (version === request.value) playbackError.value = jellyfinError(error)
    } finally {
      if (version === request.value) preparing.value = false
    }
  })

  const loadRange = $(async (start: number, end: number) => {
    viewport.value = { start, end }
    const current = ready.value
    if (!current || current.detail) return
    const version = request.value
    const range = ++rangeRequest.value
    const pages: Record<number, JellyfinPlaylistSlice> = {}
    const offsets = []
    for (
      let offset = start - (start % JELLYFIN_PLAYLIST_PAGE_SIZE);
      offset <= end && offset < current.total;
      offset += JELLYFIN_PLAYLIST_PAGE_SIZE
    )
      offsets.push(offset)
    if (offsets.every((offset) => current.pages[offset])) return
    try {
      await Promise.all(
        offsets.map(async (offset) => {
          const page = current.pages[offset] ?? (await getJellyfinPlaylistPage(current.id, offset))
          if (page.kind !== 'page' || page.total !== current.total)
            throw new Error('The playlist changed. Refresh playlists to see the latest tracks.')
          pages[offset] = page
        })
      )
      if (version === request.value && range === rangeRequest.value && ready.value && !detail.value)
        view.value = { ...current, pages }
    } catch (error) {
      if (version === request.value && range === rangeRequest.value) playbackError.value = jellyfinError(error)
    }
  })

  const readFirst = $(async (refresh: boolean) => {
    const connection = store.musicSources.jellyfin
    const id = props.playlist.id
    const version = ++request.value
    preparing.value = false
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
    if (!(refresh && view.value.state === 'ready' && view.value.generation === connection.generation))
      view.value = { state: 'loading' }
    if (connection.state !== 'ready') return
    const current = () =>
      request.value === version &&
      props.playlist.id === id &&
      store.musicSources.jellyfin.generation === connection.generation
    try {
      const first = await getJellyfinPlaylistPage(id, 0)
      if (!current()) return
      const base = { state: 'ready' as const, generation: connection.generation, id }
      if (first.kind === 'complete') {
        view.value = { ...base, total: first.detail.entries.length, pages: {}, detail: first.detail }
        return first.detail.entries.length <= JELLYFIN_PLAYLIST_PAGE_SIZE ? 'small' : 'large'
      } else {
        view.value = { ...base, total: first.total, pages: { 0: first } }
        if (refresh) await loadRange(viewport.value.start, viewport.value.end)
        return current() ? 'large' : undefined
      }
    } catch (error) {
      if (!current()) return
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      view.value = code === 'disconnected' ? { state: 'signIn' } : { state: 'error', message: jellyfinError(error) }
      if (refresh) throw new Error(jellyfinError(error))
    }
  })

  useVisibleTask$(({ track, cleanup }) => {
    const search = track(() => q.value.trim())
    const needsDetail = track(() => Boolean(ready.value && !detail.value))
    track(() => request.value)
    if (!search || !needsDetail) return
    const timer = setTimeout(() => void ensureDetail(), LIBRARY_SEARCH_DELAY_MS)
    cleanup(() => clearTimeout(timer))
  })
  const positions = useComputed$(() =>
    detail.value && q.value.trim() ? jellyfinPlaylistMatches(detail.value, q.value) : undefined
  )
  const count = useComputed$(() => positions.value?.length ?? ready.value?.total ?? 0)
  return { view, request, ready, detail, preparing, readFirst, loadRange, ensureDetail, positions, count }
}
