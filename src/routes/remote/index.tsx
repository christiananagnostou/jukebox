import { $, component$, useComputed$, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'
import { Link, type DocumentHead } from '@builder.io/qwik-city'

import type { RemoteAccessStatus, TailscaleStatus } from '~/App'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { invoke } from '~/services/native-command'
import { privateRouteStatus, remotePlayerStatus } from '~/services/remote-status'
import { getErrorMessage } from '~/utils/Errors'

import { StoreContext } from '../layout'

export default component$(() => {
  const store = useContext(StoreContext)
  const state = useStore({
    remoteAccessBusy: false,
    checkingLocal: false,
    tailscaleAction: '' as '' | 'refresh' | 'start' | 'stop',
    tailscaleActionError: '',
    localStatusError: '',
    routeStatusError: '',
    remoteAccess: undefined as RemoteAccessStatus | undefined,
    tailscale: undefined as TailscaleStatus | undefined,
  })

  const checkStatus = $(async (force = false) => {
    if (state.remoteAccessBusy || state.checkingLocal || state.tailscaleAction) return
    state.localStatusError = ''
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
    state.tailscaleActionError = ''
    try {
      state.remoteAccess = await invoke<RemoteAccessStatus>('set_remote_access_enabled', {
        enabled: !state.remoteAccess.enabled,
      })
      remotePlayerStatus.set(state.remoteAccess)
      store.settings.remoteAccessEnabled = state.remoteAccess.enabled
    } catch (error) {
      state.tailscaleActionError = getErrorMessage(error)
    } finally {
      state.remoteAccessBusy = false
    }
  })

  const runTailscaleAction = $(async (action: 'start' | 'stop') => {
    if (state.tailscaleAction || state.remoteAccessBusy || (action === 'start' && !state.remoteAccess?.running)) return
    state.tailscaleAction = action
    state.tailscaleActionError = ''
    const command = action === 'start' ? 'start_tailscale_serve' : 'stop_tailscale_serve'
    try {
      state.tailscale = await invoke<TailscaleStatus>(command)
      privateRouteStatus.set(state.tailscale)
    } catch (error) {
      state.tailscaleActionError = getErrorMessage(error)
    } finally {
      state.tailscaleAction = ''
    }
  })

  const privateAccessReady = useComputed$(() =>
    Boolean(state.remoteAccess?.running && state.tailscale?.serveConfigured)
  )
  const statusUnknown = useComputed$(() => !state.remoteAccess || !state.tailscale)
  const statusCheckFailed = useComputed$(() => Boolean(state.localStatusError || state.routeStatusError))

  return (
    <section class="desktop-page" aria-labelledby="remote-heading">
      <PageToolbar title="Remote listening" id="remote-heading">
        <button
          type="button"
          class="page-refresh-action"
          aria-label="Check status"
          disabled={Boolean(state.tailscaleAction) || state.checkingLocal || state.remoteAccessBusy}
          aria-busy={state.checkingLocal || state.tailscaleAction === 'refresh'}
          onClick$={() => checkStatus(true)}
        >
          {state.checkingLocal || state.tailscaleAction === 'refresh' ? 'Checking…' : 'Check status'}
        </button>
        <Link class="workspace-link" href="/settings/">
          All settings
        </Link>
      </PageToolbar>
      <div class="workspace-page remote-workspace">
        <div class="remote-status-line" role="status" data-ready={privateAccessReady.value ? 'true' : 'false'}>
          <span aria-hidden="true" />
          <div>
            <strong>
              {statusCheckFailed.value
                ? 'Could not confirm private listening status'
                : statusUnknown.value
                  ? 'Checking private listening…'
                  : privateAccessReady.value
                    ? 'Private listening is ready'
                    : 'Private listening is not connected'}
            </strong>
            <p>
              {statusCheckFailed.value
                ? 'Select Check status to try again.'
                : privateAccessReady.value
                  ? 'Open the private address on another signed-in device.'
                  : 'Use the local player and Tailscale to listen on your other devices.'}
            </p>
          </div>
        </div>

        <ol class="remote-step-list">
          <li data-complete={state.remoteAccess?.running ? 'true' : 'false'}>
            <span class="remote-step-number">1</span>
            <div class="remote-step-body">
              <header>
                <div>
                  <h2>Run the local player</h2>
                  <p>Serves Jukebox only to this computer until a private HTTPS route is connected.</p>
                </div>
                <button
                  class="settings-switch"
                  type="button"
                  role="switch"
                  aria-checked={state.remoteAccess?.enabled ?? store.settings.remoteAccessEnabled}
                  aria-busy={state.remoteAccessBusy}
                  disabled={
                    !state.remoteAccess ||
                    state.checkingLocal ||
                    state.remoteAccessBusy ||
                    state.tailscaleAction === 'start' ||
                    state.tailscaleAction === 'stop'
                  }
                  data-checked={(state.remoteAccess?.enabled ?? store.settings.remoteAccessEnabled) ? 'true' : 'false'}
                  onClick$={toggleRemoteAccess}
                >
                  <span aria-hidden="true" />
                  <span class="sr-only">Run the local remote-listening player</span>
                </button>
              </header>

              <div class="remote-step-detail">
                {state.remoteAccess && (
                  <span class="remote-state-badge" data-ready={state.remoteAccess.running ? 'true' : 'false'}>
                    {state.remoteAccess.running
                      ? 'Local player running'
                      : state.remoteAccess.error
                        ? 'Local player unavailable'
                        : state.remoteAccess.enabled
                          ? 'Local player starting'
                          : 'Local player stopped'}
                  </span>
                )}
                {!state.remoteAccess && !state.localStatusError && <p>Checking the local player…</p>}
                {(state.localStatusError || state.remoteAccess?.error) && (
                  <p class="settings-message" data-tone="error" role="alert">
                    {state.localStatusError || state.remoteAccess?.error}
                  </p>
                )}
              </div>
            </div>
          </li>

          <li data-complete={state.tailscale?.serveConfigured ? 'true' : 'false'}>
            <span class="remote-step-number">2</span>
            <div class="remote-step-body">
              <header>
                <div>
                  <h2>Connect with Tailscale</h2>
                  <p>Jukebox uses a dedicated Serve port so existing private routes remain untouched.</p>
                </div>
              </header>

              <div class="remote-step-detail">
                {state.routeStatusError ? (
                  <p class="settings-message" data-tone="error" role="alert">
                    {state.routeStatusError}
                  </p>
                ) : !state.tailscale ? (
                  <p>Checking Tailscale…</p>
                ) : !state.tailscale.installed ? (
                  <p>
                    Install Tailscale on this computer and the listening device, then sign both into the same tailnet.
                  </p>
                ) : state.tailscale.serveConfigured ? (
                  <div class="remote-ready-address">
                    <span class="remote-state-badge" data-ready="true">
                      Private route active
                    </span>
                    {state.tailscale.url && <code>{state.tailscale.url}</code>}
                    <p>Open this address in Safari, then use Share → Add to Home Screen for quick access.</p>
                    {state.tailscale.serveManaged ? (
                      <button
                        class="workspace-secondary-action"
                        type="button"
                        disabled={Boolean(state.tailscaleAction) || state.remoteAccessBusy}
                        onClick$={() => runTailscaleAction('stop')}
                      >
                        {state.tailscaleAction === 'stop' ? 'Stopping…' : 'Stop private route'}
                      </button>
                    ) : (
                      <p class="settings-message" data-tone="warning">
                        This route is shared, so Jukebox will not remove it automatically.
                      </p>
                    )}
                  </div>
                ) : state.tailscale.connected ? (
                  state.tailscale.recommendedHttpsPort ? (
                    <div class="remote-ready-address">
                      <p>
                        A dedicated private HTTPS port is available: {state.tailscale.recommendedHttpsPort}. Existing
                        routes will not be changed.
                      </p>
                      <button
                        class="workspace-primary-action"
                        type="button"
                        disabled={
                          Boolean(state.tailscaleAction) || state.remoteAccessBusy || !state.remoteAccess?.running
                        }
                        onClick$={() => runTailscaleAction('start')}
                      >
                        {state.tailscaleAction === 'start' ? 'Starting…' : 'Start private listening'}
                      </button>
                    </div>
                  ) : (
                    <p class="settings-message" data-tone="warning">
                      {state.tailscale.error ||
                        'No private HTTPS port is available. Stop an unused endpoint, then check again.'}
                    </p>
                  )
                ) : (
                  <div>
                    <p>Open Tailscale and sign in before connecting private HTTPS.</p>
                    {state.tailscale.backendState && <p class="remote-muted">State: {state.tailscale.backendState}</p>}
                    {state.tailscale.error && (
                      <p class="settings-message" data-tone="error">
                        {state.tailscale.error}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          </li>
        </ol>

        {state.tailscaleActionError && (
          <p class="settings-message remote-action-error" data-tone="error" role="alert">
            {state.tailscaleActionError}
          </p>
        )}

        <p class="remote-privacy-note">
          The music server stays local to this computer. Tailscale Serve makes it available only to devices authorized
          on the same private network.
        </p>
      </div>
    </section>
  )
})

export const head: DocumentHead = {
  title: 'Remote listening · Jukebox',
  meta: [{ name: 'description', content: 'Listen to Jukebox securely from another device.' }],
}
