import { $, component$, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import type { RemoteAccessStatus, TailscaleStatus } from '~/App'
import { CompanionDevices } from '~/components/settings/CompanionDevices'
import { SettingsShell } from '~/components/settings/SettingsShell'
import { Switch } from '~/components/Shared/Switch'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { RefreshIcon } from '~/components/svg/RefreshIcon'
import {
  listeningStatus,
  changeListening,
  listeningChange,
  type ListeningAction,
  privateRouteStatus,
  remotePlayerStatus,
  routeDescription,
} from '~/services/remote-status'
import { getErrorMessage } from '~/utils/Errors'

import { StoreActionsContext, StoreContext } from '../layout'

export default component$(() => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const state = useStore({
    busy: '' as '' | 'refresh' | ListeningAction,
    actionError: '',
    localStatusError: '',
    routeStatusError: '',
    remoteAccess: undefined as RemoteAccessStatus | undefined,
    tailscale: undefined as TailscaleStatus | undefined,
  })

  const checkStatus = $(async (force = false, actionError = '') => {
    state.busy = 'refresh'
    state.localStatusError = ''
    state.routeStatusError = ''
    state.actionError = actionError
    if (listeningChange) {
      try {
        await listeningChange
      } catch (error) {
        state.actionError = getErrorMessage(error)
        force = true
      }
    }
    await Promise.all([
      force && actions.refreshPlaybackDevices(),
      remotePlayerStatus.read(force).then(
        (player) => {
          state.remoteAccess = player
          store.settings.remoteAccessEnabled = player.enabled
        },
        (error) => {
          state.remoteAccess = undefined
          state.localStatusError = getErrorMessage(error) || 'Could not check the local server.'
        }
      ),
      privateRouteStatus.read(force).then(
        (route) => {
          state.tailscale = route
        },
        (error) => {
          state.tailscale = undefined
          state.routeStatusError = getErrorMessage(error) || 'Could not check Tailscale.'
        }
      ),
    ])
    state.busy = ''
  })

  useVisibleTask$(() => {
    void checkStatus()
  })

  const run = $(async (action: ListeningAction) => {
    if (state.busy || !state.remoteAccess) return
    state.busy = action
    state.actionError = ''
    let failure = ''
    try {
      await changeListening(action, state.remoteAccess, state.tailscale)
    } catch (error) {
      failure = getErrorMessage(error) || 'Could not change the connection.'
    }
    await checkStatus(!!failure, failure)
  })

  const failure = state.localStatusError || state.routeStatusError
  const status: ReturnType<typeof listeningStatus> = failure
    ? { title: 'Could not check the connection', help: failure, address: undefined }
    : listeningStatus(state.remoteAccess, state.tailscale)
  const route = state.tailscale
  const player = state.remoteAccess
  const busy = !!state.busy
  const changing = busy && state.busy !== 'refresh'
  const address = changing ? undefined : status.address
  const listening = status.action === 'stop'
  return (
    <SettingsShell title="Playback devices">
      <button
        q:slot="actions"
        type="button"
        class="workspace-secondary-action"
        aria-label="Check status"
        title="Check status"
        disabled={busy}
        aria-busy={state.busy === 'refresh'}
        onClick$={() => !state.busy && checkStatus(true)}
      >
        <RefreshIcon />
        <span>Check status</span>
      </button>

      {!listening && (
        <section class="settings-control-group remote-controls" aria-label="Playback devices controls">
          <div class="settings-control-row">
            <div aria-live="polite">
              <h2>
                <NavigationIcon name="remote" />
                {status.title}
              </h2>
              {status.help && <p>{status.help}</p>}
            </div>
            {status.action === 'start' ? (
              <button
                class="workspace-secondary-action"
                type="button"
                disabled={busy}
                aria-label="Start private listening"
                onClick$={() => run('start')}
              >
                {state.busy === 'start' ? 'Starting…' : 'Start'}
              </button>
            ) : null}
          </div>
        </section>
      )}
      {state.actionError && (
        <p class="settings-message" data-tone="error" role="alert">
          {state.actionError}
        </p>
      )}
      <CompanionDevices key={address || 'offline'} address={address} />
      <details class="settings-disclosure">
        <summary>
          Connection details
          <NavigationIcon name="chevron" />
        </summary>
        <div class="settings-control-group">
          <div class="settings-control-row">
            <div>
              <h2>Tailscale</h2>
              <p>Connects your devices privately. Audio streams directly from Jellyfin.</p>
              <p>{routeDescription(route)}</p>
            </div>
            {listening && (
              <button
                class="workspace-secondary-action"
                type="button"
                disabled={busy}
                aria-label="Stop private listening"
                onClick$={() => run('stop')}
              >
                {state.busy === 'stop' ? 'Stopping…' : 'Stop'}
              </button>
            )}
            {route?.serveManaged && !listening && (
              <button
                class="workspace-secondary-action"
                type="button"
                disabled={busy || !player}
                aria-label="Stop private route"
                onClick$={() => run('stop')}
              >
                Stop route
              </button>
            )}
          </div>
          <div class="settings-control-row">
            <div>
              <h2>Local server</h2>
              <p>Runs on this computer while private listening is on.</p>
            </div>
            <Switch
              label="Run local server"
              checked={player?.enabled ?? store.settings.remoteAccessEnabled}
              busy={state.busy === 'toggle-server'}
              disabled={!player || busy}
              onToggle$={() => run('toggle-server')}
            />
          </div>
        </div>
      </details>
    </SettingsShell>
  )
})

export const head: DocumentHead = {
  title: 'Playback devices · Jukebox',
  meta: [{ name: 'description', content: 'Move Jellyfin playback between this computer and Jukebox for iPhone.' }],
}
