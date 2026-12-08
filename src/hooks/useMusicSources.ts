import { $, useVisibleTask$ } from '@builder.io/qwik'

import type { Store } from '~/App'
import {
  jellyfinBrowseCache,
  jellyfinError,
  jellyfinHealth,
  jellyfinLibraries,
  jellyfinStatus,
  subscribeJellyfinCatalog,
  subscribeJellyfinSession,
} from '~/services/jellyfin'
import { MUSIC_SCOPE_STORAGE_KEY, parseMusicScope, reduceMusicSources, type MusicScope } from '~/services/music-sources'

export function useMusicSources(store: Store) {
  const selectMusicScope = $((scope: MusicScope) => {
    store.musicSources = reduceMusicSources(store.musicSources, { type: 'selectScope', scope })
    try {
      localStorage.setItem(MUSIC_SCOPE_STORAGE_KEY, JSON.stringify(scope))
    } catch {
      // A restricted browser can still use the selection for the current session.
    }
  })

  const refreshMusicSources = $(async () => {
    jellyfinBrowseCache.clearPlaylists()
    const generation = store.musicSources.jellyfin.generation + 1
    store.musicSources = reduceMusicSources(store.musicSources, { type: 'checkJellyfin', generation })
    try {
      const status = await jellyfinStatus()
      if (store.musicSources.jellyfin.generation !== generation) return
      if (status.connected) void jellyfinHealth.check()
      const result = status.connected
        ? { state: 'ready' as const, libraries: await jellyfinLibraries() }
        : status.warning
          ? { state: 'unavailable' as const, message: status.warning }
          : { state: 'disconnected' as const }
      store.musicSources = reduceMusicSources(store.musicSources, { type: 'finishJellyfin', generation, result })
    } catch (error) {
      store.musicSources = reduceMusicSources(store.musicSources, {
        type: 'finishJellyfin',
        generation,
        result: { state: 'unavailable', message: jellyfinError(error) },
      })
    }
  })

  useVisibleTask$(
    ({ cleanup }) => {
      let saved: string | null = null
      try {
        saved = localStorage.getItem(MUSIC_SCOPE_STORAGE_KEY)
      } catch {
        // Playback and browsing still initialize on restricted origins.
      }
      store.musicSources = reduceMusicSources(store.musicSources, {
        type: 'restorePreference',
        scope: parseMusicScope(saved),
      })
      const unsubscribe = subscribeJellyfinSession((event) => {
        if (event === 'settled') {
          void refreshMusicSources()
          return
        }
        const generation = store.musicSources.jellyfin.generation + 1
        store.musicSources = reduceMusicSources(store.musicSources, { type: 'checkJellyfin', generation })
        if (event === 'expired') {
          store.musicSources = reduceMusicSources(store.musicSources, {
            type: 'finishJellyfin',
            generation,
            result: { state: 'disconnected' },
          })
        }
      })
      let previousHealth = store.jellyfinHealth
      const stopHealth = jellyfinHealth.subscribe((value) => {
        store.jellyfinHealth = value
        if (
          value === 'reachable' &&
          previousHealth === 'unreachable' &&
          store.musicSources.jellyfin.state === 'unavailable'
        ) {
          void refreshMusicSources()
        }
        previousHealth = value
      })
      const networkChanged = () => {
        if (document.visibilityState === 'visible') void jellyfinHealth.check(true)
      }
      window.addEventListener('focus', networkChanged)
      document.addEventListener('visibilitychange', networkChanged)
      window.addEventListener('online', networkChanged)
      window.addEventListener('offline', networkChanged)
      const heartbeat = window.setInterval(() => {
        if (document.visibilityState === 'visible') void jellyfinHealth.check()
      }, 30_000)
      let disposed = false
      let stopCatalog: (() => void) | undefined
      void subscribeJellyfinCatalog((event) => {
        if (disposed || event === 'status') return
        if (event === 'failed') {
          void jellyfinHealth.check()
          return
        }
        jellyfinBrowseCache.clear()
        if (event === 'accessChanged') {
          void refreshMusicSources()
        } else {
          store.jellyfinCatalogRefreshKey += 1
        }
      })
        .then((stop) => {
          if (disposed) stop()
          else stopCatalog = stop
        })
        .catch(() => undefined)
      cleanup(() => {
        disposed = true
        stopCatalog?.()
        unsubscribe()
        stopHealth()
        window.clearInterval(heartbeat)
        window.removeEventListener('focus', networkChanged)
        document.removeEventListener('visibilitychange', networkChanged)
        window.removeEventListener('online', networkChanged)
        window.removeEventListener('offline', networkChanged)
        store.musicSources = reduceMusicSources(store.musicSources, {
          type: 'checkJellyfin',
          generation: store.musicSources.jellyfin.generation + 1,
        })
      })
      void refreshMusicSources()
    },
    { strategy: 'document-ready' }
  )

  return { refreshMusicSources, selectMusicScope }
}
