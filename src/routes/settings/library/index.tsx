import { $, component$, useComputed$, useContext, useOnWindow, useStore, useVisibleTask$ } from '@builder.io/qwik'
import { useNavigate, type DocumentHead } from '@builder.io/qwik-city'
import { listen } from '@tauri-apps/api/event'
import { audioDir } from '@tauri-apps/api/path'

import { SettingsShell } from '~/components/settings/SettingsShell'
import { Switch } from '~/components/Shared/Switch'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { RefreshIcon } from '~/components/svg/RefreshIcon'
import { savePreferences } from '~/services/bootstrap'
import { pickMusicFolders } from '~/services/dialog-client'
import { clearLibrarySongs } from '~/services/library-db'
import {
  addLibraryRoot,
  cancelLibraryRefresh,
  isLibraryRefreshActive,
  LIBRARY_REFRESH_EVENT,
  libraryRefreshProgress,
  libraryRefreshSummary,
  listLibraryRefreshes,
  recordLibraryRefresh,
  listLibraryRoots,
  setLibraryRootEnabled,
  watcherStatusLabel,
  type LibraryRefresh,
  type LibraryRoot,
} from '~/services/library-refresh'
import { getErrorMessage } from '~/utils/Errors'

import { StoreActionsContext, StoreContext } from '../../layout'

export default component$(() => {
  const navigate = useNavigate()
  useOnWindow(
    'hashchange',
    $(() => {
      if (window.location.hash === '#jellyfin-heading') void navigate('/settings/jellyfin/', { replaceState: true })
    })
  )
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const state = useStore({
    confirmClear: false,
    loading: true,
    updatingRoot: null as number | null,
    displayError: '',
    savingDisplay: false,
    error: '',
    refreshes: {} as Record<string, LibraryRefresh>,
    roots: [] as LibraryRoot[],
  })
  const sortedRoots = useComputed$(() =>
    [...state.roots].sort(
      (a, b) =>
        Number(Boolean(store.libraryCatalog.folderErrors[b.id])) -
        Number(Boolean(store.libraryCatalog.folderErrors[a.id]))
    )
  )
  const isBusy = useComputed$(() => store.sync.status === 'scanning' || store.sync.status === 'importing')

  useVisibleTask$(
    ({ cleanup }) => {
      let disposed = false
      let unlisten: (() => void) | undefined
      const loadState = async () => {
        try {
          const [roots, refreshes] = await Promise.all([listLibraryRoots(), listLibraryRefreshes()])
          if (disposed) return
          state.roots = roots
          for (const refresh of refreshes) recordLibraryRefresh(state.refreshes, refresh)
        } catch (error) {
          if (!disposed) state.error = getErrorMessage(error)
        } finally {
          if (!disposed) state.loading = false
        }
      }

      void listen<LibraryRefresh>(LIBRARY_REFRESH_EVENT, ({ payload }) => {
        if (disposed) return
        if (!recordLibraryRefresh(state.refreshes, payload) || isLibraryRefreshActive(payload)) return
        void listLibraryRoots()
          .then((roots) => {
            if (!disposed) state.roots = roots
          })
          .catch((error) => {
            if (!disposed) state.error = getErrorMessage(error)
          })
      })
        .then((stop) => {
          if (disposed) return stop()
          unlisten = stop
          void loadState()
        })
        .catch(() => void loadState())

      cleanup(() => {
        disposed = true
        unlisten?.()
      })
    },
    { strategy: 'document-ready' }
  )

  const registerFolder = $(async (path: string) => {
    await savePreferences(store, { musicFolder: path })
    const root = await addLibraryRoot(path)
    state.roots = [...state.roots.filter((item) => item.id !== root.id), root]
    state.error = ''
  })

  const chooseMusicFolder = $(async () => {
    try {
      const [selected] = await pickMusicFolders({
        multiple: false,
        defaultPath: store.settings.musicFolder || undefined,
      })
      if (selected) await registerFolder(selected)
    } catch (error) {
      state.error = getErrorMessage(error)
    }
  })

  const restoreDefaultFolder = $(async () => {
    try {
      await registerFolder(await audioDir())
    } catch (error) {
      state.error = getErrorMessage(error)
    }
  })

  const refreshRoot = $(async (rootId: number) => {
    try {
      const refresh = await storeActions.refreshLibraryFolder(rootId)
      recordLibraryRefresh(state.refreshes, refresh)
      state.error = ''
    } catch (error) {
      state.error = getErrorMessage(error)
    }
  })

  const cancelRefresh = $(async (scanId: number) => {
    try {
      const refresh = await cancelLibraryRefresh(scanId)
      recordLibraryRefresh(state.refreshes, refresh)
      state.error = ''
    } catch (error) {
      state.error = getErrorMessage(error)
    }
  })

  const toggleRoot = $(async (root: LibraryRoot) => {
    if (state.updatingRoot !== null) return
    state.updatingRoot = root.id
    try {
      const updated = await setLibraryRootEnabled(root.id, !root.enabled)
      state.roots = state.roots.map((item) => (item.id === updated.id ? updated : item))
      if (!updated.enabled) delete store.libraryCatalog.folderErrors[updated.id]
      state.error = ''
    } catch (error) {
      state.error = getErrorMessage(error)
    } finally {
      state.updatingRoot = null
    }
  })

  const clearDisabled = isBusy.value || state.loading || state.updatingRoot !== null || !!state.error
  const clearLibrary = $(async () => {
    if (!state.confirmClear || clearDisabled) return
    state.confirmClear = false
    store.sync.status = 'scanning'
    store.sync.processed = 0
    store.sync.total = 0
    store.sync.message = 'Clearing library'

    try {
      const disabled = await Promise.all(
        state.roots.filter((root) => root.enabled).map((root) => setLibraryRootEnabled(root.id, false))
      )
      const disabledById = new Map(disabled.map((root) => [root.id, root]))
      state.roots = state.roots.map((root) => disabledById.get(root.id) || root)
      for (const { id } of disabled) delete store.libraryCatalog.folderErrors[id]
      await clearLibrarySongs()
      await storeActions.clearPlayback()
      store.libraryCatalog.refreshKey += 1
      store.sync.status = 'idle'
      store.sync.message = ''
    } catch (error) {
      store.sync.status = 'error'
      store.sync.message = getErrorMessage(error)
    }
  })

  return (
    <SettingsShell title="Library settings">
      <section class="settings-control-group" aria-labelledby="music-folders-heading">
        <header class="settings-group-header">
          <div>
            <h2 id="music-folders-heading">
              <NavigationIcon name="folder" />
              Music folders
            </h2>
            <p>Jukebox watches enabled folders for new and changed music.</p>
          </div>
          <button
            class="workspace-secondary-action"
            type="button"
            onClick$={chooseMusicFolder}
            disabled={isBusy.value || state.loading}
          >
            <NavigationIcon name="plus" />
            Add folder
          </button>
        </header>
        {store.sync.status === 'error' && store.sync.message && (
          <p class="settings-message" data-tone="error" role="alert">
            {store.sync.message}
          </p>
        )}
        {state.error && (
          <p class="settings-message" data-tone="error" role="alert">
            {state.error}
          </p>
        )}

        {state.loading ? (
          <p class="settings-empty" role="status">
            Checking folders…
          </p>
        ) : state.roots.length ? (
          <ul class="settings-root-list" aria-label="Music folders">
            {sortedRoots.value.map((root) => {
              const refresh = state.refreshes[String(root.id)]
              const active = isLibraryRefreshActive(refresh)
              const progress = refresh && libraryRefreshProgress(refresh)
              const summary = libraryRefreshSummary(refresh)
              const errorSummary =
                root.enabled &&
                (store.libraryCatalog.folderErrors[root.id] ||
                  refresh?.reconciliation?.errorSummary ||
                  refresh?.scan.errorSummary)

              return (
                <li key={root.id}>
                  <div class="settings-root-main">
                    <div>
                      <p class="settings-root-path" title={root.path}>
                        {root.path}
                      </p>
                    </div>
                    <Switch
                      label={`Watch ${root.path}`}
                      checked={root.enabled}
                      busy={state.updatingRoot === root.id}
                      disabled={active || isBusy.value || state.updatingRoot !== null}
                      onToggle$={() => toggleRoot(root)}
                    />
                  </div>
                  <div class="settings-scan">
                    <div>
                      {' '}
                      <p class="settings-root-state">
                        {root.enabled ? watcherStatusLabel(root.watchStatus) : 'Disabled'}
                        {refresh && !summary ? ` · ${refresh.status.replaceAll('_', ' ')}` : ''}
                      </p>
                      {summary && <p class="settings-root-state">{summary}</p>}
                    </div>
                    {active && refresh ? (
                      <button
                        class="workspace-secondary-action"
                        type="button"
                        aria-label={`Cancel refresh for ${root.path}`}
                        onClick$={() => cancelRefresh(refresh.scan.id)}
                      >
                        Cancel refresh
                      </button>
                    ) : (
                      <button
                        class="workspace-secondary-action"
                        type="button"
                        aria-label={`${errorSummary ? 'Retry scan for' : 'Refresh'} ${root.path}`}
                        disabled={!root.enabled || isBusy.value || state.updatingRoot === root.id}
                        onClick$={() => refreshRoot(root.id)}
                      >
                        <RefreshIcon /> {errorSummary ? 'Retry scan' : 'Refresh'}
                      </button>
                    )}
                  </div>
                  {active && progress && (
                    <progress
                      class="settings-progress"
                      value={progress.total ? progress.processed : undefined}
                      max={progress.total || undefined}
                    >
                      {progress.total ? `${progress.processed}/${progress.total}` : 'Scanning'}
                    </progress>
                  )}
                  {errorSummary && (
                    <p class="settings-message" data-tone="error" role="alert">
                      {errorSummary}
                    </p>
                  )}
                </li>
              )
            })}
          </ul>
        ) : (
          !state.error && <p class="settings-empty">Add a folder to start watching it for music.</p>
        )}
      </section>
      <details class="settings-disclosure">
        <summary>
          More folder options
          <NavigationIcon name="chevron" />
        </summary>
        <div class="settings-disclosure-body">
          <p>Add the Music folder for this user account.</p>
          <button
            class="workspace-secondary-action"
            type="button"
            onClick$={restoreDefaultFolder}
            disabled={isBusy.value || state.loading}
          >
            Add system music folder
          </button>
        </div>
      </details>

      <section class="settings-toggle" aria-labelledby="library-display-heading">
        <label class="settings-control-row">
          <span>
            <strong id="library-display-heading">Collapse duplicate copies</strong>
            <span>Show matching albums and songs once. You can still choose which copy to play.</span>
          </span>
          <input
            class="app-checkbox"
            aria-labelledby="library-display-heading"
            type="checkbox"
            checked={store.settings.collapseDuplicateCopies}
            disabled={!store.bootstrap.settingsReady || state.savingDisplay}
            onChange$={async (_, input) => {
              state.savingDisplay = true
              state.displayError = ''
              try {
                await savePreferences(store, { collapseDuplicateCopies: input.checked })
              } catch (error) {
                input.checked = store.settings.collapseDuplicateCopies
                state.displayError = getErrorMessage(error)
              } finally {
                state.savingDisplay = false
              }
            }}
          />
        </label>
        {state.displayError && (
          <p class="settings-message" role="alert" data-tone="error">
            {state.displayError}
          </p>
        )}
      </section>

      <details
        class="settings-disclosure"
        onToggle$={(_, panel) => {
          if (!panel.open) state.confirmClear = false
        }}
      >
        <summary>
          Reset local library
          <NavigationIcon name="chevron" />
        </summary>
        <div class="settings-disclosure-body">
          <div>
            {state.confirmClear && <strong role="alert">Clear your local library?</strong>}
            <p>This turns off folder watching and clears the local index and queue. Your music files stay in place.</p>
          </div>
          <div class="settings-action-row settings-clear-actions">
            {state.confirmClear ? (
              <>
                <button class="settings-danger-action" type="button" onClick$={clearLibrary} disabled={clearDisabled}>
                  Confirm clear library
                </button>
                <button class="workspace-secondary-action" type="button" onClick$={() => (state.confirmClear = false)}>
                  Cancel
                </button>
              </>
            ) : (
              <button
                class="settings-danger-action"
                type="button"
                onClick$={() => (state.confirmClear = true)}
                disabled={clearDisabled}
              >
                Clear library…
              </button>
            )}
          </div>
        </div>
        {isBusy.value && <progress class="settings-progress">Working</progress>}
      </details>
    </SettingsShell>
  )
})

export const head: DocumentHead = {
  title: 'Library settings · Jukebox',
  meta: [{ name: 'description', content: 'Manage Jukebox music folders and the local catalog.' }],
}
