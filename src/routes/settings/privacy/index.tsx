import { $, component$, useStore } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import { SettingsShell } from '~/components/settings/SettingsShell'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { clearPlayHistory } from '~/services/history-client'
import { invoke } from '~/services/native-command'
import { getErrorMessage } from '~/utils/Errors'

export default component$(() => {
  const state = useStore({
    diagnosticsAction: '' as '' | 'copy' | 'open',
    diagnosticsError: '',
    diagnosticsMessage: '',
    historyAction: '' as '' | 'clear' | 'confirm',
    historyError: '',
    historyMessage: '',
  })

  const clearHistory = $(async () => {
    if (state.historyAction !== 'confirm') return
    state.historyAction = 'clear'
    state.historyError = ''
    state.historyMessage = ''
    try {
      const result = await clearPlayHistory()
      state.historyMessage = result.affected
        ? `Cleared ${result.affected} listening ${result.affected === 1 ? 'entry' : 'entries'}.`
        : 'Listening history is already empty.'
    } catch (error) {
      state.historyError = getErrorMessage(error)
    } finally {
      state.historyAction = ''
    }
  })

  const runDiagnosticsAction = $(async (action: 'copy' | 'open') => {
    if (state.diagnosticsAction) return
    state.diagnosticsAction = action
    state.diagnosticsError = ''
    state.diagnosticsMessage = ''
    try {
      if (action === 'copy') {
        await invoke('copy_diagnostics_summary')
        state.diagnosticsMessage = 'Diagnostics summary copied.'
      } else {
        state.diagnosticsMessage = await invoke<string>('open_diagnostics_directory')
      }
    } catch (error) {
      state.diagnosticsError = getErrorMessage(error)
    } finally {
      state.diagnosticsAction = ''
    }
  })

  return (
    <SettingsShell title="Privacy & diagnostics">
      <section class="settings-control-group" aria-labelledby="listening-history-heading">
        <div class="settings-control-row">
          <header>
            <h2 id="listening-history-heading">
              <NavigationIcon name="clock" />
              Listening history
            </h2>
            <p>Keeps up to 10,000 plays for Recently Played and Most Played. No file paths are saved.</p>
          </header>

          <div class="settings-action-row">
            {state.historyAction === 'confirm' ? (
              <>
                <button class="settings-danger-action" type="button" onClick$={clearHistory}>
                  Confirm clear history
                </button>
                <button class="workspace-secondary-action" type="button" onClick$={() => (state.historyAction = '')}>
                  Cancel
                </button>
              </>
            ) : (
              <button
                aria-label="Clear listening history…"
                class="workspace-secondary-action"
                type="button"
                disabled={state.historyAction === 'clear'}
                onClick$={() => {
                  state.historyAction = 'confirm'
                  state.historyError = ''
                  state.historyMessage = ''
                }}
              >
                {state.historyAction === 'clear' ? 'Clearing…' : 'Clear history…'}
              </button>
            )}
          </div>
        </div>
        {state.historyMessage && (
          <p class="settings-message" data-tone="success" aria-live="polite">
            {state.historyMessage}
          </p>
        )}
        {state.historyError && (
          <p class="settings-message" data-tone="error" role="alert">
            {state.historyError}
          </p>
        )}
      </section>

      <section class="settings-control-group" aria-labelledby="diagnostics-heading">
        <div class="settings-control-row">
          <header>
            <h2 id="diagnostics-heading">
              <NavigationIcon name="privacy" />
              Diagnostics
            </h2>
            <p>
              Copy a summary for a bug report. It excludes music paths, filenames, device names and private network
              addresses.
            </p>
          </header>
          <button
            class="workspace-secondary-action"
            type="button"
            disabled={Boolean(state.diagnosticsAction)}
            onClick$={() => runDiagnosticsAction('copy')}
          >
            <NavigationIcon name="copy" />
            {state.diagnosticsAction === 'copy' ? 'Copying…' : 'Copy summary'}
          </button>
        </div>
        <div class="settings-control-row">
          <header>
            <h2>
              <NavigationIcon name="folder" />
              Log files
            </h2>
            <p>Find jukebox.log on this computer.</p>
          </header>
          <button
            class="workspace-secondary-action"
            type="button"
            aria-label="Open diagnostics folder"
            disabled={Boolean(state.diagnosticsAction)}
            onClick$={() => runDiagnosticsAction('open')}
          >
            {state.diagnosticsAction === 'open' ? 'Opening…' : 'Open folder'}
          </button>
        </div>
        {state.diagnosticsMessage && (
          <p class="settings-message select-text" data-tone="success" aria-live="polite">
            {state.diagnosticsMessage}
          </p>
        )}
        {state.diagnosticsError && (
          <p class="settings-message" data-tone="error" role="alert">
            {state.diagnosticsError}
          </p>
        )}
      </section>
    </SettingsShell>
  )
})

export const head: DocumentHead = {
  title: 'Privacy & diagnostics · Jukebox',
  meta: [{ name: 'description', content: 'Manage Jukebox listening history and privacy-safe diagnostics.' }],
}
