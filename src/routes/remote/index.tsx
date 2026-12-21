import { component$, Fragment, useContext } from '@builder.io/qwik'
import { Link, type DocumentHead } from '@builder.io/qwik-city'

import { PairingCode } from '~/components/settings/PairingCode'
import { SettingsShell } from '~/components/settings/SettingsShell'
import { useDeviceConnection } from '~/components/settings/useDeviceConnection'
import { usePhonePairing } from '~/components/settings/usePhonePairing'
import { Switch } from '~/components/Shared/Switch'
import { NavigationIcon } from '~/components/svg/NavigationIcon'

import { StoreActionsContext, StoreContext } from '../layout'

function connectionCaption(busy: string, online: boolean, allowed: boolean) {
  if (busy === 'start') return 'Connecting…'
  if (busy === 'stop') return 'Going offline…'
  if (online) return 'Paired devices can control Jellyfin playback.'
  return allowed ? 'Waiting for a private connection.' : 'Offline. Your devices stay paired.'
}

export default component$(() => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const connection = useDeviceConnection()
  const { state, change } = connection
  const { state: pairing, pair, remove, copy, shareRankings } = usePhonePairing(connection)
  const devices = store.devices?.devices ?? []
  const signedIn = store.devices?.signedIn
  const { status, busy } = state
  const allowed = !!(state.player?.enabled || state.player?.running)
  const online = status.kind === 'online'
  const changing = busy === 'start' || busy === 'stop'
  const canPair = signedIn && !pairing.invitation && (online || (status.kind === 'offline' && !devices.length))
  const showSwitch = allowed || (devices.length > 0 && status.kind === 'offline')
  const firstPair = canPair && !devices.length
  return (
    <SettingsShell title="Playback devices">
      {canPair && devices.length > 0 && (
        <button
          q:slot="actions"
          type="button"
          class="workspace-secondary-action device-add"
          aria-label="Add device"
          title="Pair iPhone"
          disabled={pairing.busy || changing}
          onClick$={pair}
        >
          <NavigationIcon name="plus" />
        </button>
      )}

      <section class="settings-control-group remote-controls" aria-label="Playback devices controls">
        {status.kind === 'checking' && (
          <div class="settings-control-row">
            <div role="status">
              <h2>
                <NavigationIcon name="remote" />
                Checking connection…
              </h2>
            </div>
          </div>
        )}
        {showSwitch && (
          <div class="settings-control-row">
            <div>
              <h2>
                <NavigationIcon name="computer" />
                Allow connections
              </h2>
              <p aria-live="polite">{connectionCaption(busy, online, allowed)}</p>
            </div>
            <Switch
              label="Allow connections"
              checked={allowed}
              busy={changing}
              disabled={!!busy || pairing.busy}
              onToggle$={() => change(allowed ? 'stop' : 'start')}
            />
          </div>
        )}
        {status.kind === 'setup' && (
          <div class="settings-control-row">
            <div role={status.download ? 'status' : 'alert'}>
              <h2>
                <NavigationIcon name="remote" />
                {status.title}
              </h2>
              <p>{status.help}</p>
            </div>
            {status.download ? (
              <button
                type="button"
                class="workspace-primary-action"
                disabled={!!busy}
                onClick$={() => change('download')}
              >
                {busy === 'download' ? 'Opening…' : 'Get Tailscale'}
              </button>
            ) : (
              <button
                type="button"
                class="workspace-secondary-action"
                disabled={!!busy}
                onClick$={() => change('retry')}
              >
                {busy === 'retry' ? 'Checking…' : 'Try again'}
              </button>
            )}
          </div>
        )}
        {devices.length > 0 && allowed && status.kind === 'offline' && (
          <div class="settings-control-row">
            <p>The private connection stopped.</p>
            <button type="button" class="workspace-secondary-action" disabled={!!busy} onClick$={() => change('start')}>
              Reconnect
            </button>
          </div>
        )}
        {state.error && (
          <p class="settings-message" data-tone="error" role="alert">
            {state.error}
          </p>
        )}

        {status.kind !== 'checking' &&
          (store.devices === null ? (
            <div class="settings-control-row">
              <p role="alert">Couldn’t check paired devices.</p>
              <button type="button" class="workspace-secondary-action" onClick$={actions.refreshPlaybackDevices}>
                Try again
              </button>
            </div>
          ) : store.devices === undefined ? (
            <div class="settings-control-row">
              <p role="status">Checking your Jellyfin sign-in…</p>
            </div>
          ) : !signedIn ? (
            <div class="settings-control-row">
              <div>
                <h2>
                  <NavigationIcon name="jellyfin" />
                  Connect Jellyfin
                </h2>
                <p>Sign in to the same Jellyfin account on both devices to pair.</p>
              </div>
              <Link class="workspace-secondary-action" href="/settings/jellyfin/">
                Jellyfin settings
              </Link>
            </div>
          ) : (
            firstPair && (
              <div class="settings-control-row">
                <div>
                  <h2>
                    <NavigationIcon name="phone" />
                    Jukebox for iPhone
                  </h2>
                  <p>
                    Use the same Jellyfin account to control playback and share daily listening time. Local files stay
                    on this computer.
                  </p>
                  {!online && <p>Pairing turns on private connections through Tailscale.</p>}
                </div>
                <button
                  class="workspace-primary-action"
                  type="button"
                  onClick$={pair}
                  disabled={pairing.busy || changing}
                >
                  {pairing.busy ? 'Preparing…' : 'Pair iPhone'}
                </button>
              </div>
            )
          ))}
      </section>

      {pairing.invitation && (
        <section class="remote-overview" aria-label="Pair iPhone">
          <div>
            <h2>
              <NavigationIcon name="phone" />
              Pair iPhone
            </h2>
            <p>On iPhone, tap your profile → Playback devices → Scan QR code.</p>
            <p>
              Confirm <bdi>{new URL(pairing.invitation.origin).host}</bdi> within two minutes.
            </p>
            <p>Daily Jellyfin totals sync automatically. Choose whether to include song history on iPhone.</p>
            <div class="settings-action-row">
              <button
                type="button"
                class="workspace-secondary-action"
                aria-label="Copy pairing link"
                title="Copy pairing link"
                onClick$={copy}
              >
                <NavigationIcon name="copy" />
                Copy link
              </button>
              <button
                type="button"
                class="workspace-secondary-action"
                disabled={pairing.busy}
                onClick$={() => remove()}
              >
                Cancel
              </button>
            </div>
          </div>
          <PairingCode address={pairing.invitation.uri} />
        </section>
      )}

      {devices.length > 0 && (
        <div class="settings-control-group" aria-label="Paired devices" role="region" aria-live="polite">
          {devices.map((device) => (
            <Fragment key={device.id}>
              <div class="settings-control-row">
                <div>
                  <h2>
                    <NavigationIcon name="phone" />
                    {device.name}
                  </h2>
                  <p>
                    {online && store.devices?.output.online.includes(device.id) ? 'Connected' : 'Paired'}
                    {device.rankingsManagedByPhone &&
                      (device.rankingsEnabled ? ' · Daily totals and song history' : ' · Daily totals only')}
                  </p>
                </div>
                <button
                  type="button"
                  class="workspace-secondary-action"
                  disabled={pairing.busy}
                  aria-label={'Unpair ' + device.name}
                  onClick$={() => remove(device.id)}
                >
                  Unpair
                </button>
              </div>
              {!device.rankingsManagedByPhone && (
                <div class="settings-control-row">
                  <div>
                    <h2>Share rankings</h2>
                    <p>
                      This pairing needs permission in both apps to share Jellyfin song IDs, play counts and time for up
                      to a year. Pair again to manage song history from iPhone alone.
                    </p>
                  </div>
                  <Switch
                    label={'Share rankings with ' + device.name}
                    checked={!!device.rankingsEnabled}
                    disabled={pairing.busy}
                    onToggle$={() => shareRankings(device.id, !device.rankingsEnabled)}
                  />
                </div>
              )}
            </Fragment>
          ))}
          {devices.some((device) => device.rankingsManagedByPhone || device.rankingsEnabled) && (
            <p class="settings-message">
              To change this on iPhone, tap your profile → Playback devices → Include song history.
            </p>
          )}
        </div>
      )}
      {pairing.message && (
        <p class="settings-message" role="status">
          {pairing.message}
        </p>
      )}
      {pairing.error && (
        <p class="settings-message" data-tone="error" role="alert">
          {pairing.error}
        </p>
      )}
    </SettingsShell>
  )
})

export const head: DocumentHead = {
  title: 'Playback devices · Jukebox',
  meta: [{ name: 'description', content: 'Move Jellyfin playback between this computer and Jukebox for iPhone.' }],
}
