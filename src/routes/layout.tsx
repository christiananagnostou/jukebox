import {
  component$,
  createContextId,
  Slot,
  useComputed$,
  useContextProvider,
  useStore,
  useVisibleTask$,
} from '@builder.io/qwik'
import { useLocation, useNavigate } from '@builder.io/qwik-city'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { audioDir } from '@tauri-apps/api/path'

import type { SettingsSnapshot, Store, StoreActions } from '~/App'
import {
  applySettingsBootstrap,
  DEFAULT_SETTINGS,
  SETTINGS_BOOTSTRAP_ERROR_MESSAGE,
  SETTINGS_SAVE_ERROR_MESSAGE,
} from '~/services/bootstrap'
import { useKeyboardShortcuts } from '~/hooks/useKeyboardShortcuts'
import Nav from '~/components/nav'
import Footer from '~/components/footer'
import AudioSidebar from '~/components/audio-sidebar'
import { ArtistPageState } from '~/hooks/useArtistPage'
import { LibraryStore } from '~/hooks/useLibraryPage'
import { useAudioPlayer } from '~/hooks/useAudioPlayer'
import { useCommittedCatalogSearch } from '~/hooks/useLibrarySearch'
import { useMusicSources } from '~/hooks/useMusicSources'
import { JellyfinWorkspaceContext, type JellyfinWorkspaceState } from '~/jellyfin/workspace'
import { useLibraryCatalog } from '~/services/library-client'
import { addLibraryRoot, listLibraryRoots, useLibraryRefreshEvents } from '~/services/library-refresh'
import { createMusicSources, scopeIncludesLocal } from '~/services/music-sources'
import { createPlaybackViewState } from '~/services/playback-view'

export const StoreContext = createContextId<Store>('store-context')
export const StoreActionsContext = createContextId<StoreActions>('store-actions-context')

export default component$(() => {
  const store = useStore<Store>(
    {
      libraryCatalog: {
        error: '',
        loadedSongCount: 0,
        pages: {},
        refreshKey: 0,
        revision: 0,
        status: 'loading',
        total: 0,
      },
      musicSources: createMusicSources(),
      playback: createPlaybackViewState(),
      jellyfinRatingsRevision: 0,
      listeningHistoryRevision: 0,
      sorting: 'default',
      catalogSearch: '',
      searchTerms: {},
      settings: {
        closeOnX: false,
        musicFolder: '',
        remoteAccessEnabled: false,
      },
      bootstrap: {
        libraryStatus: 'loading',
        libraryError: '',
        settingsWarning: '',
      },
      sync: {
        status: 'idle',
        processed: 0,
        total: 0,
        lastRunAt: '',
        message: '',
      },
      ...LibraryStore,
      ...ArtistPageState,
      showKeyShortcuts: false,
    },
    { deep: true }
  )
  useContextProvider(StoreContext, store)
  useVisibleTask$(({ cleanup }) => {
    let active = true
    const subscription = listen('play-history://changed', () => {
      if (active) store.listeningHistoryRevision += 1
    }).catch((error) => console.error('Could not subscribe to listening history changes.', error))
    cleanup(() => {
      active = false
      void subscription.then((unlisten) => unlisten?.())
    })
  })
  const jellyfinConnection = useStore<JellyfinWorkspaceState['connection']>({
    checked: false,
    connected: false,
    library: '',
    roots: [],
    tab: 'albums',
    scroll: {},
  })
  useContextProvider(JellyfinWorkspaceContext, { connection: jellyfinConnection })

  useCommittedCatalogSearch(store)
  const audioActions = useAudioPlayer(store)
  const sourceActions = useMusicSources(store)
  const location = useLocation()
  const navigate = useNavigate()
  useVisibleTask$(
    () => {
      // The packaged static shell cannot see a link's parameters on first render.
      const url = new URL(window.location.href)
      if (url.hash !== location.url.hash || url.search !== location.url.search) {
        void navigate(url, { replaceState: true, scroll: false })
      }
    },
    { strategy: 'document-ready' }
  )
  const songsPage = useComputed$(
    () =>
      /^\/songs\/?$/.test(location.url.pathname) &&
      store.musicSources.preference.state === 'ready' &&
      scopeIncludesLocal(store.musicSources)
  )
  const libraryActions = useLibraryCatalog(store, songsPage)
  const storeActions: StoreActions = { ...audioActions, ...libraryActions, ...sourceActions }
  useContextProvider(StoreActionsContext, storeActions)

  useKeyboardShortcuts(store, storeActions)
  useLibraryRefreshEvents(store)

  useVisibleTask$(async () => {
    try {
      const snapshot = await invoke<SettingsSnapshot>('get_settings')
      store.settings = snapshot.settings
      applySettingsBootstrap(store.bootstrap, {
        settings: snapshot.settings,
        warning: snapshot.warning?.message || '',
      })
    } catch {
      store.settings = { ...DEFAULT_SETTINGS }
      store.bootstrap.settingsWarning = SETTINGS_BOOTSTRAP_ERROR_MESSAGE
    }

    if (!store.bootstrap.settingsWarning && !store.settings.musicFolder) {
      const musicFolder = await audioDir().catch(() => '')
      if (musicFolder) {
        try {
          const snapshot = await invoke<SettingsSnapshot>('set_settings', {
            settings: { ...store.settings, musicFolder },
          })
          store.settings = snapshot.settings
          store.bootstrap.settingsWarning = snapshot.warning?.message || ''
        } catch {
          store.bootstrap.settingsWarning = SETTINGS_SAVE_ERROR_MESSAGE
        }
      }
    }

    if (!store.bootstrap.settingsWarning && store.settings.musicFolder) {
      try {
        const roots = await listLibraryRoots()
        if (!roots.length) await addLibraryRoot(store.settings.musicFolder)
      } catch {
        store.sync.status = 'error'
        store.sync.message = 'The saved music folder could not be registered.'
      }
    }
  })

  return (
    <div
      class="app-shell"
      data-player-open={
        store.playback.current || store.playback.queue.length || store.playback.canUndoQueueEdit ? 'true' : 'false'
      }
    >
      <Nav />

      <main class="app-main h-screen max-h-screen min-w-0 flex flex-col relative">
        <div class="min-h-0 w-full flex flex-col flex-1">
          <Slot />
        </div>
        <Footer />
      </main>

      <AudioSidebar />
    </div>
  )
})
