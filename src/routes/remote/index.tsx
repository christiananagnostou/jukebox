import { $, component$, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import type { RemoteAccessStatus, TailscaleStatus } from '~/App'
import { CompanionDevices } from '~/components/settings/CompanionDevices'
import { PairingCode } from '~/components/settings/PairingCode'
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

import { StoreContext } from '../layout'

export default component$(() => {
  const store = useContext(StoreContext)
  const state = useStore({
    busy: '' as '' | 'refresh' | ListeningAction,
    actionError: '',
    copyMessage: '',
    localStatusError: '',
    routeStatusError: '',
    remoteAccess: undefined as RemoteAccessStatus | undefined,
    tailscale: undefined as TailscaleStatus | undefined,
  })

  const checkStatus = $(async (force = false, actionError = '') => {
    state.busy = 'refresh'
    state.localStatusError = ''
    state.routeStatusError = ''
    state.copyMessage = ''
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
    state.copyMessage = ''
    let failure = ''
    try {
      await changeListening(action, state.remoteAccess, state.tailscale)
    } catch (error) {
      failure = getErrorMessage(error) || 'Could not change remote listening.'
    }
    await checkStatus(!!failure, failure)
  })

  const failure = state.localStatusError || state.routeStatusError
  const status: ReturnType<typeof listeningStatus> = failure
    ? { title: 'Could not check remote listening', help: failure, address: undefined }
    : listeningStatus(state.remoteAccess, state.tailscale)
  const route = state.tailscale
  const player = state.remoteAccess
  const busy = !!state.busy
  const changing = busy && state.busy !== 'refresh'
  const address = changing ? undefined : status.address
  const listening = status.action === 'stop'
  // Custom Serve paths can exceed the byte capacity of a high-correction QR code.
  const showCode = address && new TextEncoder().encode(address).length <= 1273
  return (
    <SettingsShell title="Remote listening">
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

      <section class="settings-control-group remote-controls" aria-label="Remote listening controls">
        <div class="settings-control-row">
          <div aria-live="polite">
            <h2>
              <NavigationIcon name="remote" />
              {status.title}
            </h2>
            {status.help && <p>{status.help}</p>}
          </div>
          {listening ? (
            <button
              class="workspace-secondary-action"
              type="button"
              disabled={busy}
              aria-label="Stop private listening"
              onClick$={() => run('stop')}
            >
              {state.busy === 'stop' ? 'Stopping…' : 'Stop'}
            </button>
          ) : status.action === 'start' ? (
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
        {state.actionError && (
          <p class="settings-message" data-tone="error" role="alert">
            {state.actionError}
          </p>
        )}
      </section>
      <CompanionDevices key={address || 'offline'} address={address}>
        {address && (
          <section class="remote-overview">
            <div>
              <h2>
                <NavigationIcon name="phone" />
                Listen in a browser
              </h2>
              <p>Keep Jukebox open while listening.</p>
              <div class="remote-address">
                <code>{address}</code>
                <button
                  type="button"
                  class="workspace-secondary-action"
                  aria-label="Copy address"
                  title="Copy address"
                  onClick$={async () => {
                    try {
                      await navigator.clipboard.writeText(address)
                      state.copyMessage = 'Address copied.'
                    } catch {
                      state.copyMessage = 'Select the address and copy it manually.'
                    }
                  }}
                >
                  <NavigationIcon name="copy" />
                </button>
              </div>
              <p role="status">
                {state.copyMessage ||
                  (showCode
                    ? 'Scan with your phone. On iPhone, use Share → Add to Home Screen in Safari.'
                    : 'This address is too long for a QR code. Copy it to your phone instead.')}
              </p>
            </div>
            {showCode && <PairingCode address={address} />}
          </section>
        )}
      </CompanionDevices>
      <details class="settings-disclosure">
        <summary>
          Connection details
          <NavigationIcon name="chevron" />
        </summary>
        <div class="settings-control-group">
          <div class="settings-control-row">
            <div>
              <h2>Tailscale</h2>
              <p>{routeDescription(route)}</p>
            </div>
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
              <p>Starts automatically with private listening. Turn it on separately for local access.</p>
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
  title: 'Remote listening · Jukebox',
  meta: [{ name: 'description', content: 'Listen to Jukebox securely from another device.' }],
}
