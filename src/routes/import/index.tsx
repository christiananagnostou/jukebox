import { $, component$, useComputed$, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'
import { Link, type DocumentHead } from '@builder.io/qwik-city'

import { SettingsShell } from '~/components/settings/SettingsShell'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { useLibraryImporter } from '~/hooks/useLibraryImporter'
import { listenForMusicDrops, pickMusicFiles, pickMusicFolders } from '~/services/dialog-client'
import { getErrorMessage } from '~/utils/Errors'

import { StoreContext } from '../layout'

export default component$(() => {
  const store = useContext(StoreContext)
  const { importPaths } = useLibraryImporter(store)
  const state = useStore({
    action: '' as '' | 'files' | 'folders' | 'import',
    error: '',
    errors: [] as string[],
    folders: 0,
    imported: 0,
    selectionCount: 0,
  })

  const runImport = $(async (paths: string[]) => {
    if (!paths.length || state.action) return
    state.action = 'import'
    state.error = ''
    state.errors = []
    state.folders = 0
    state.imported = 0
    state.selectionCount = paths.length
    try {
      const result = await importPaths(paths)
      state.errors = result.errors
      state.folders = result.folders
      state.imported = result.imported
    } catch (error) {
      state.error = getErrorMessage(error)
    } finally {
      state.action = ''
    }
  })

  const choose = $(async (kind: 'files' | 'folders') => {
    if (state.action) return
    state.action = kind
    state.error = ''
    try {
      const defaultPath = store.settings.musicFolder || undefined
      const selected =
        kind === 'files' ? await pickMusicFiles(defaultPath) : await pickMusicFolders({ multiple: true, defaultPath })
      state.action = ''
      if (selected.length) await runImport(selected)
    } catch (error) {
      state.error = getErrorMessage(error)
      state.action = ''
    }
  })

  useVisibleTask$(({ cleanup }) => {
    cleanup(
      listenForMusicDrops(
        (paths) => void runImport(paths),
        () => {
          state.error = 'Drag and drop is unavailable. Choose folders or files instead.'
        }
      )
    )
  })

  const busy = useComputed$(() => Boolean(state.action) || store.sync.status === 'importing')
  const hasSummary = useComputed$(() => !busy.value && Boolean(state.selectionCount) && !state.error)
  const progress = useComputed$(() =>
    store.sync.total ? Math.min(100, (store.sync.processed / store.sync.total) * 100) : 0
  )

  return (
    <SettingsShell title="Import music">
      <Link
        q:slot="actions"
        class="workspace-link"
        href="/settings/library/#music-folders-heading"
        aria-label="Manage music folders"
        title="Manage music folders"
      >
        <NavigationIcon name="folder" />
        <span>Manage music folders</span>
      </Link>
      <section class="import-drop-zone" aria-labelledby="choose-music-heading" aria-busy={busy.value}>
        <NavigationIcon name="import" />
        <h2 id="choose-music-heading">Drop music here</h2>
        <p>Drag in audio files or folders. Your music stays where it is.</p>
        <div class="settings-action-row">
          <button
            class="workspace-primary-action"
            type="button"
            onClick$={() => choose('folders')}
            disabled={busy.value}
          >
            <NavigationIcon name="folder" />
            {state.action === 'folders' ? 'Opening…' : 'Choose folders'}
          </button>
          <button
            class="workspace-secondary-action"
            type="button"
            onClick$={() => choose('files')}
            disabled={busy.value}
          >
            <NavigationIcon name="songs" />
            {state.action === 'files' ? 'Opening…' : 'Choose files'}
          </button>
        </div>
        <p class="import-formats">MP3 · FLAC · ALAC/M4A · AAC · OGG · WAV</p>
      </section>

      {(state.action === 'import' || store.sync.status === 'importing') && (
        <section class="import-status" aria-live="polite" aria-label="Import progress">
          <div>
            <strong>{store.sync.message || 'Preparing import'}</strong>
            <span>
              {store.sync.total
                ? `${store.sync.processed.toLocaleString()} of ${store.sync.total.toLocaleString()}`
                : 'Working'}
            </span>
          </div>
          <progress value={store.sync.total ? store.sync.processed : undefined} max={store.sync.total || undefined}>
            {progress.value}%
          </progress>
        </section>
      )}

      {state.error && (
        <p class="workspace-error" role="alert">
          {state.error}
        </p>
      )}

      {hasSummary.value && (
        <section class="import-summary" aria-labelledby="import-summary-heading">
          <div>
            <h2 id="import-summary-heading">
              {state.errors.length
                ? 'Some items need attention'
                : state.folders
                  ? 'Your library is updating'
                  : state.imported
                    ? 'Import complete'
                    : 'No supported music was found'}
            </h2>
            <p>
              {state.folders.toLocaleString()} {state.folders === 1 ? 'folder' : 'folders'} added ·{' '}
              {state.imported.toLocaleString()} {state.imported === 1 ? 'file' : 'files'} imported
              {state.errors.length ? ` · ${state.errors.length.toLocaleString()} failed` : ''}
            </p>
          </div>
          <div class="flex flex-wrap gap-2">
            <Link class="workspace-primary-action" href="/songs/">
              Browse songs
            </Link>
          </div>
          {state.errors.length > 0 && (
            <details class="import-errors">
              <summary>Show {state.errors.length.toLocaleString()} import issues</summary>
              <ul>
                {state.errors.slice(0, 20).map((error, index) => (
                  <li key={`${index}:${error}`}>{error}</li>
                ))}
              </ul>
              {state.errors.length > 20 && <p>Showing the first 20 issues.</p>}
            </details>
          )}
        </section>
      )}
      <div class="import-methods">
        <div>
          <NavigationIcon name="folder" />
          <p>
            <strong>Folders</strong>Jukebox watches for changes and adds new music automatically.
          </p>
        </div>
        <div>
          <NavigationIcon name="songs" />
          <p>
            <strong>Files</strong>Only the songs you choose are added. The rest of the folder stays out of your library.
          </p>
        </div>
      </div>
    </SettingsShell>
  )
})

export const head: DocumentHead = {
  title: 'Import music · Jukebox',
  meta: [{ name: 'description', content: 'Add folders and audio files to your local Jukebox library.' }],
}
