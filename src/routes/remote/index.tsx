import { $, component$, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import type { RemoteAccessStatus, TailscaleStatus } from '~/App'
import { SettingsShell } from '~/components/settings/SettingsShell'
import { Switch } from '~/components/Shared/Switch'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { RefreshIcon } from '~/components/svg/RefreshIcon'
import { invoke } from '~/services/native-command'
import {
  listeningStatus,
  playerDescription,
  privateRouteStatus,
  remotePlayerStatus,
  routeDescription,
} from '~/services/remote-status'
import { getErrorMessage } from '~/utils/Errors'

import { StoreContext } from '../layout'

export default component$(() => {
  const store = useContext(StoreContext)
  const state = useStore({
    remoteAccessBusy: false,
    checkingLocal: false,
    tailscaleAction: '' as '' | 'refresh' | 'start' | 'stop',
    actionError: '',
    copyMessage: '',
    localStatusError: '',
    routeStatusError: '',
    remoteAccess: undefined as RemoteAccessStatus | undefined,
    tailscale: undefined as TailscaleStatus | undefined,
  })

  const checkStatus = $(async (force = false) => {
    if (state.remoteAccessBusy || state.checkingLocal || state.tailscaleAction) return
    state.localStatusError = ''
    state.actionError = ''
    state.copyMessage = ''
    state.routeStatusError = ''
    const local = force ? undefined : remotePlayerStatus.fresh()
    const route = force ? undefined : privateRouteStatus.fresh()
    if (local) state.remoteAccess = local
    if (route) state.tailscale = route
    state.checkingLocal = !local
    state.tailscaleAction = route ? '' : 'refresh'
    await Promise.all([
      !local &&
        remotePlayerStatus
          .read(force)
          .then(
            (status) => {
              state.remoteAccess = status
            },
            (error) => {
              state.remoteAccess = undefined
              state.localStatusError = getErrorMessage(error) || 'Could not check the local player.'
            }
          )
          .finally(() => {
            state.checkingLocal = false
          }),
      !route &&
        privateRouteStatus
          .read(force)
          .then(
            (status) => {
              state.tailscale = status
            },
            (error) => {
              state.tailscale = undefined
              state.routeStatusError = getErrorMessage(error) || 'Could not check Tailscale.'
            }
          )
          .finally(() => {
            state.tailscaleAction = ''
          }),
    ])
  })

  useVisibleTask$(() => {
    void checkStatus()
  })

  const toggleRemoteAccess = $(async () => {
    if (
      state.remoteAccessBusy ||
      state.checkingLocal ||
      !state.remoteAccess ||
      state.tailscaleAction === 'start' ||
      state.tailscaleAction === 'stop'
    )
      return
    state.remoteAccessBusy = true
    state.actionError = ''
    state.copyMessage = ''
    try {
      state.remoteAccess = await invoke<RemoteAccessStatus>('set_remote_access_enabled', {
        enabled: !state.remoteAccess.enabled,
      })
      remotePlayerStatus.set(state.remoteAccess)
      store.settings.remoteAccessEnabled = state.remoteAccess.enabled
    } catch (error) {
      state.actionError = getErrorMessage(error)
    } finally {
      state.remoteAccessBusy = false
    }
  })

  const runTailscaleAction = $(async (action: 'start' | 'stop') => {
    if (state.tailscaleAction || state.remoteAccessBusy || (action === 'start' && !state.remoteAccess?.running)) return
    state.tailscaleAction = action
    state.actionError = ''
    state.copyMessage = ''
    const command = action === 'start' ? 'start_tailscale_serve' : 'stop_tailscale_serve'
    try {
      state.tailscale = await invoke<TailscaleStatus>(command)
      privateRouteStatus.set(state.tailscale)
    } catch (error) {
      state.actionError = getErrorMessage(error)
    } finally {
      state.tailscaleAction = ''
    }
  })

  const failure = state.localStatusError || state.routeStatusError
  const status = failure
    ? { title: 'Could not check remote listening', help: failure, address: undefined }
    : listeningStatus(state.remoteAccess, state.tailscale)
  const checking = state.checkingLocal || state.tailscaleAction === 'refresh'
  const changing = state.tailscaleAction === 'start' || state.tailscaleAction === 'stop'
  const route = state.tailscale
  const player = state.remoteAccess
  return (
    <SettingsShell title="Remote listening">
      <button
        q:slot="actions"
        type="button"
        class="page-refresh-action"
        aria-label="Check status"
        title="Check status"
        disabled={checking || changing || state.remoteAccessBusy}
        aria-busy={checking}
        onClick$={() => checkStatus(true)}
      >
        <RefreshIcon />
        <span>{checking ? 'Checking…' : 'Check status'}</span>
      </button>

      <section class="remote-overview" aria-live="polite">
        <h2>
          <NavigationIcon name="phone" />
          {status.title}
        </h2>
        {status.help && <p>{status.help}</p>}
        {status.address && (
          <>
            <div class="remote-address">
              <code>{status.address}</code>
              <button
                type="button"
                class="workspace-secondary-action"
                onClick$={async () => {
                  const address = status.address
                  if (!address) return
                  try {
                    await navigator.clipboard.writeText(address)
                    state.copyMessage = 'Address copied.'
                  } catch {
                    state.copyMessage = 'Select the address and copy it manually.'
                  }
                }}
              >
                <NavigationIcon name="copy" /> Copy address
              </button>
            </div>
            {state.copyMessage && <p role="status">{state.copyMessage}</p>}
            <p>On iPhone, open it in Safari and choose Share → Add to Home Screen.</p>
          </>
        )}
      </section>

      <section class="settings-control-group" aria-label="Remote listening controls">
        <div class="settings-control-row">
          <div>
            <h2>
              <NavigationIcon name="window" />
              Local player
            </h2>
            <p>{state.localStatusError ? 'Check status to try again.' : playerDescription(player)}</p>
          </div>
          <Switch
            label="Run the local remote-listening player"
            checked={player?.enabled ?? store.settings.remoteAccessEnabled}
            busy={state.remoteAccessBusy}
            disabled={!player || state.checkingLocal || changing}
            onToggle$={toggleRemoteAccess}
          />
        </div>
        <div class="settings-control-row">
          <div>
            <h2>
              <NavigationIcon name="remote" />
              Tailscale
            </h2>
            <p>{state.routeStatusError ? 'Check status to try again.' : routeDescription(route)}</p>
          </div>
          {route?.serveConfigured ? (
            route.serveManaged && (
              <button
                class="workspace-secondary-action"
                type="button"
                disabled={checking || changing || state.remoteAccessBusy}
                onClick$={() => runTailscaleAction('stop')}
              >
                {state.tailscaleAction === 'stop' ? 'Stopping…' : 'Stop private route'}
              </button>
            )
          ) : route?.connected && !!route.recommendedHttpsPort && !route.error ? (
            <button
              class="workspace-primary-action"
              type="button"
              disabled={checking || changing || state.remoteAccessBusy || !player?.running || !!player.error}
              onClick$={() => runTailscaleAction('start')}
            >
              {state.tailscaleAction === 'start' ? 'Starting…' : 'Start private listening'}
            </button>
          ) : null}
        </div>
        {state.actionError && (
          <p class="settings-message" data-tone="error" role="alert">
            {state.actionError}
          </p>
        )}
      </section>
      <p class="settings-note">
        Keep Jukebox open on this computer. Only devices with access to your private Tailscale network can connect.
      </p>
    </SettingsShell>
  )
})

export const head: DocumentHead = {
  title: 'Remote listening · Jukebox',
  meta: [{ name: 'description', content: 'Listen to Jukebox securely from another device.' }],
}
