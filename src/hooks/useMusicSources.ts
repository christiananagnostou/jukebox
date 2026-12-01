import { $, useVisibleTask$ } from '@builder.io/qwik'

import type { Store } from '~/App'
import { jellyfinError, jellyfinLibraries, jellyfinStatus, subscribeJellyfinSession } from '~/services/jellyfin'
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
    const generation = store.musicSources.jellyfin.generation + 1
    store.musicSources = reduceMusicSources(store.musicSources, { type: 'checkJellyfin', generation })
    try {
      const status = await jellyfinStatus()
      if (store.musicSources.jellyfin.generation !== generation) return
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
      cleanup(() => {
        unsubscribe()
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
