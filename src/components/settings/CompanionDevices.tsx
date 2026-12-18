import { $, component$, useContext, useStore, useTask$, useVisibleTask$ } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { StoreContext } from '~/routes/layout'
import { invoke } from '~/services/native-command'
import { getErrorMessage } from '~/utils/Errors'

import { PairingCode } from './PairingCode'

type Invitation = { id: string; uri: string }
const cancel = (id: string) => invoke<void>('cancel_companion_pairing', { id })

export const CompanionDevices = component$(({ address }: { address?: string }) => {
  const store = useContext(StoreContext)
  const state = useStore({
    invitation: undefined as (Invitation & { knownIds: string[] }) | undefined,
    busy: false,
    message: '',
    error: '',
    closed: false,
  })

  useTask$(({ track }) => {
    const invitation = track(() => state.invitation)
    if (!invitation) return
    const status = track(() => store.devices)
    if (!status?.signedIn) {
      state.invitation = undefined
      state.message = ''
    } else if (status.devices.some((device) => !invitation.knownIds.includes(device.id))) {
      state.invitation = undefined
      state.message = 'iPhone paired.'
    }
  })

  useVisibleTask$(
    ({ cleanup }) => {
      cleanup(() => {
        state.closed = true
        if (state.invitation) void cancel(state.invitation.id).catch(() => undefined)
      })
    },
    { strategy: 'document-ready' }
  )

  useVisibleTask$(({ track, cleanup }) => {
    const id = track(() => state.invitation?.id)
    if (!id) return
    const timeout = window.setTimeout(() => {
      if (state.invitation?.id !== id) return
      state.invitation = undefined
      state.message = 'Code expired. Pair again to get a new code.'
    }, 120_000)
    cleanup(() => {
      clearTimeout(timeout)
    })
  })

  const pair = $(async () => {
    if (state.busy) return
    state.busy = true
    state.message = ''
    state.error = ''
    try {
      const knownIds = store.devices?.devices.map((device) => device.id) ?? []
      const invite = await invoke<Invitation>('begin_companion_pairing')
      if (state.closed) await cancel(invite.id)
      else state.invitation = { ...invite, knownIds }
    } catch (error) {
      state.error = getErrorMessage(error) || 'Could not create a pairing code.'
    } finally {
      state.busy = false
    }
  })

  const remove = $(async (id: string, pairing: boolean) => {
    if (state.busy) return
    state.busy = true
    state.message = ''
    try {
      if (pairing) {
        await cancel(id)
        state.invitation = undefined
      } else {
        await invoke<void>('revoke_companion', { id })
        state.message = 'iPhone unpaired.'
      }
      state.error = ''
    } catch {
      state.error = pairing ? 'Could not cancel pairing. Try again.' : 'Could not remove this device. Try again.'
    } finally {
      state.busy = false
    }
  })

  const devices = store.devices?.devices ?? []
  const signedIn = store.devices?.signedIn
  const invitation = state.invitation
  const available = address && new URL(address).pathname === '/'

  if (!address && signedIn !== false && !devices.length && !state.error && !state.message) return null

  return (
    <>
      {invitation && (
        <section class="remote-overview" aria-label="Pair iPhone">
          <div>
            <h2>
              <NavigationIcon name="phone" />
              Pair iPhone
            </h2>
            <p>On iPhone, open Profile → Playback devices → Scan QR code. This code expires in two minutes.</p>
            <div class="settings-action-row">
              <button
                type="button"
                class="workspace-secondary-action"
                aria-label="Copy pairing link"
                title="Copy pairing link"
                onClick$={async () => {
                  try {
                    await navigator.clipboard.writeText(invitation.uri)
                    state.message = 'Pairing link copied.'
                  } catch {
                    state.error = 'Could not copy. Scan the code instead.'
                  }
                }}
              >
                <NavigationIcon name="copy" />
                Copy link
              </button>
              <button
                type="button"
                class="workspace-secondary-action"
                disabled={state.busy}
                onClick$={() => remove(invitation.id, true)}
              >
                Cancel
              </button>
            </div>
          </div>
          <PairingCode address={invitation.uri} />
        </section>
      )}
      <section class="settings-control-group" aria-label="Paired devices">
        {address && !available && (
          <p class="settings-message" role="alert">
            Pairing needs a dedicated HTTPS address. Your existing shared route was left in place.
          </p>
        )}
        {signedIn === false && (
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
        )}
        {devices.map((device) => (
          <div key={device.id} class="settings-control-row">
            <div>
              <h2>
                <NavigationIcon name="phone" />
                {device.name}
              </h2>
              <p>Paired · Can control Jellyfin playback</p>
            </div>
            <button
              type="button"
              class="workspace-secondary-action"
              disabled={state.busy}
              aria-label={'Unpair ' + device.name}
              onClick$={() => remove(device.id, false)}
            >
              Unpair
            </button>
          </div>
        ))}
        {available && signedIn !== false && !invitation && (
          <div class="settings-control-row">
            <div>
              <h2>
                <NavigationIcon name="phone" />
                {devices.length ? 'Another iPhone' : 'Jukebox for iPhone'}
              </h2>
              {store.devices === null ? (
                <p role="alert">Couldn’t check paired devices. Choose Check status to try again.</p>
              ) : store.devices === undefined ? (
                <p role="status">Checking your Jellyfin sign-in…</p>
              ) : (
                <p>Use the same Jellyfin account to see and control playback on both devices.</p>
              )}
              <p>Local files stay on this computer.</p>
            </div>
            {signedIn && (
              <button class="workspace-secondary-action" type="button" onClick$={pair} disabled={state.busy}>
                Pair iPhone
              </button>
            )}
          </div>
        )}
        {state.message && (
          <p class="settings-message" role="status">
            {state.message}
          </p>
        )}
        {state.error && (
          <p class="settings-message" data-tone="error" role="alert">
            {state.error}
          </p>
        )}
      </section>
    </>
  )
})
