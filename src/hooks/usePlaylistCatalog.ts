import {
  $,
  noSerialize,
  useComputed$,
  useContext,
  useSignal,
  useStore,
  useTask$,
  useVisibleTask$,
  type NoSerialize,
} from '@builder.io/qwik'

import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { jellyfinBrowseCache, listJellyfinPlaylists, type JellyfinPlaylistSummary } from '~/services/jellyfin'
import { OffsetPager, type AggregateCatalogState } from '~/services/library-client'
import { LIBRARY_SEARCH_DELAY_MS } from '~/services/library-search'
import { LOCAL_SOURCE } from '~/services/music-sources'
import {
  PlaylistPager,
  type PlaylistCatalogState,
  type PlaylistPageQuery,
  type PlaylistSummary,
} from '~/services/playlist-client'

type ServerPager = OffsetPager<JellyfinPlaylistSummary, PlaylistPageQuery & { q: string }, string>

export function usePlaylistCatalog() {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const saved = useStore<PlaylistCatalogState<PlaylistSummary>>({ error: '', pages: {}, status: 'loading', total: 0 })
  const server = useStore<AggregateCatalogState<JellyfinPlaylistSummary, string>>({
    error: '',
    pages: {},
    status: 'loading',
    total: 0,
    revision: 0,
  })
  const readers = useSignal<NoSerialize<{ saved: PlaylistPager; server: ServerPager }>>()
  const serverGeneration = useSignal(-1)
  const search = useSignal('')
  const query = useSignal('')
  const range = useSignal({ start: 0, end: -1 })

  const access = useComputed$(() => {
    const { preference, jellyfin } = store.musicSources
    if (preference.state === 'restoring') return 'checking'
    const { scope } = preference
    if (scope.kind === 'selected' && scope.sourceIds.every((id) => id === LOCAL_SOURCE.id)) return 'hidden'
    if (jellyfin.state === 'checking' || jellyfin.state === 'unavailable') return jellyfin.state
    if (
      jellyfin.state === 'ready' &&
      jellyfin.sources.some((source) => scope.kind === 'all' || scope.sourceIds.includes(source.id))
    )
      return 'ready'
    return scope.kind === 'all' ? 'hidden' : 'signIn'
  })

  useVisibleTask$(
    ({ cleanup }) => {
      const savedReader = new PlaylistPager(saved)
      const serverReader = new OffsetPager(server, listJellyfinPlaylists)
      readers.value = noSerialize({ saved: savedReader, server: serverReader })
      cleanup(() => {
        savedReader.dispose()
        serverReader.dispose()
      })
    },
    { strategy: 'document-ready' }
  )

  useTask$(({ track, cleanup }) => {
    const term = track(() => search.value.trim())
    if (!term) query.value = ''
    else {
      const timer = setTimeout(() => {
        query.value = term
      }, LIBRARY_SEARCH_DELAY_MS)
      cleanup(() => clearTimeout(timer))
    }
  })

  useTask$(({ track }) => {
    const reader = track(() => readers.value)?.saved
    const preference = track(() => store.musicSources.preference)
    const q = track(() => query.value)
    if (!reader || preference.state !== 'ready') return
    const sourceIds = preference.scope.kind === 'selected' ? [...preference.scope.sourceIds] : undefined
    void reader.reset({ q, sourceIds })
  })

  useTask$(({ track }) => {
    const reader = track(() => readers.value)?.server
    const visible = track(() => access.value)
    const generation = track(() => store.musicSources.jellyfin.generation)
    const q = track(() => query.value)
    if (!reader) return
    if (visible !== 'ready' || generation !== serverGeneration.value) reader.clear()
    serverGeneration.value = generation
    if (visible === 'ready') void reader.reset({ q })
  })

  const serverVisible = useComputed$(
    () => access.value === 'ready' && serverGeneration.value === store.musicSources.jellyfin.generation
  )
  const serverTotal = useComputed$(() => (serverVisible.value ? server.total : 0))
  const total = useComputed$(() => saved.total + serverTotal.value)
  const serverError = useComputed$(() =>
    access.value === 'unavailable'
      ? 'Jellyfin is unavailable.'
      : serverVisible.value
        ? server.error || server.metadata || ''
        : ''
  )
  const pending = useComputed$(
    () =>
      search.value.trim() !== query.value ||
      saved.status === 'loading' ||
      access.value === 'checking' ||
      (access.value === 'ready' && (!serverVisible.value || server.status === 'loading'))
  )

  // Keep saved rows in place as the account-wide Jellyfin list arrives. Both readers
  // page independently into a single scrolling viewport.
  useTask$(({ track }) => {
    const current = track(() => readers.value)
    const { start, end } = track(() => range.value)
    const savedCount = track(() => saved.total)
    const serverCount = track(() => serverTotal.value)
    if (!current || end < start) return
    if (start < savedCount) void current.saved.ensureRange(start, Math.min(end, savedCount - 1))
    if (serverCount && end >= savedCount) {
      void current.server.ensureRange(Math.max(0, start - savedCount), Math.min(end - savedCount, serverCount - 1))
    }
  })

  const reloadSaved = $(() => readers.value?.saved.reload())
  const reloadServer = $(async () => {
    if (access.value === 'unavailable') return actions.refreshMusicSources()
    if (access.value !== 'ready') return
    jellyfinBrowseCache.refreshPlaylists()
    const { start, end } = range.value
    await readers.value?.server.refresh(Math.max(0, start - saved.total), Math.max(0, end - saved.total))
  })
  const refresh = $(() => Promise.all([reloadSaved(), reloadServer()]))
  return {
    saved,
    server,
    search,
    range,
    access,
    pending,
    serverVisible,
    serverError,
    total,
    reloadSaved,
    reloadServer,
    refresh,
  }
}
