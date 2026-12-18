import { component$, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import { SettingsShell } from '~/components/settings/SettingsShell'
import { Switch } from '~/components/Shared/Switch'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { savePreferences } from '~/services/bootstrap'
import { readPreference, STARTUP_KEY, startupPages, startupPath, writePreference } from '~/services/desktop-preferences'
import { getErrorMessage } from '~/utils/Errors'

import { StoreContext } from '../../layout'

export default component$(() => {
  const store = useContext(StoreContext)
  const state = useStore({ busy: false, error: '', startup: '/', startupError: false })
  useVisibleTask$(() => {
    state.startup = startupPath(readPreference(STARTUP_KEY))
  })
  return (
    <SettingsShell title="General">
      <section class="settings-control-group" aria-label="Startup and window behavior">
        <div class="settings-control-row">
          <div>
            <h2>
              <NavigationIcon name="window" />
              Startup page
            </h2>
            <p>Open here when Jukebox launches.</p>
          </div>
          <select
            aria-label="Startup page"
            class="settings-select"
            value={state.startup}
            onChange$={(_, el) => {
              const next = startupPath(el.value)
              state.startupError = !writePreference(STARTUP_KEY, next)
              if (state.startupError) el.value = state.startup
              else state.startup = next
            }}
          >
            {startupPages.map(({ href, label }) => (
              <option key={href} value={href}>
                {label}
              </option>
            ))}
          </select>
        </div>
        {state.startupError && (
          <p class="settings-message" data-tone="error" role="alert">
            Could not save the startup page on this device.
          </p>
        )}
        <div class="settings-control-row">
          <div>
            <h2>Quit when the window closes</h2>
            <p>Leave off to keep playing music and accepting device connections in the background.</p>
          </div>
          <Switch
            label="Quit when the window closes"
            checked={store.settings.closeOnX}
            disabled={!store.bootstrap.settingsReady}
            busy={state.busy}
            onToggle$={async () => {
              if (state.busy) return
              state.busy = true
              state.error = ''
              try {
                await savePreferences(store, { closeOnX: !store.settings.closeOnX })
              } catch (error) {
                state.error = getErrorMessage(error)
              } finally {
                state.busy = false
              }
            }}
          />
        </div>
        {(state.error || store.bootstrap.settingsWarning) && (
          <p class="settings-message" data-tone="error" role="alert">
            {state.error || store.bootstrap.settingsWarning}
          </p>
        )}
      </section>
    </SettingsShell>
  )
})

export const head: DocumentHead = {
  title: 'General · Jukebox',
  meta: [{ name: 'description', content: 'Choose the startup page and window behavior.' }],
}
