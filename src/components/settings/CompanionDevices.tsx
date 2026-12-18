import { $, component$, Slot, useStore, useVisibleTask$ } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { invoke } from '~/services/native-command'
import { getErrorMessage } from '~/utils/Errors'

import { PairingCode } from './PairingCode'

type Invitation = { id: string; uri: string }
type Device = { id: string; name: string }
type DeviceStatus = { devices: Device[]; pendingId: string | null }

const cancel = (id: string) => invoke<void>('cancel_companion_pairing', { id })

export const CompanionDevices = component$(({ address }: { address?: string }) => {
  const state = useStore({
    devices: [] as Device[],
    invitation: undefined as Invitation | undefined,
    busy: false,
    message: '',
    error: '',
    closed: false,
  })

  const refresh = $(async () => {
    const id = state.invitation?.id
    try {
      const status = await invoke<DeviceStatus>('companion_status')
      if (state.closed || id !== state.invitation?.id) return
      if (id && status.pendingId !== id) {
        state.message = status.devices.some((next) => !state.devices.some((old) => old.id === next.id))
          ? 'iPhone paired.'
          : 'Code expired. Pair again to get a new code.'
        state.invitation = undefined
      }
      state.devices = status.devices
      state.error = ''
    } catch {
      state.error = 'Could not check paired devices.'
    }
  })

  useVisibleTask$(
    ({ cleanup }) => {
      void refresh()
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
    const poll = window.setInterval(() => void refresh(), 2000)
    const timeout = window.setTimeout(() => {
      if (state.invitation?.id !== id) return
      state.invitation = undefined
      state.message = 'Code expired. Pair again to get a new code.'
    }, 120_000)
    cleanup(() => {
      clearInterval(poll)
      clearTimeout(timeout)
    })
  })

  const pair = $(async () => {
    if (state.busy) return
    state.busy = true
    state.message = ''
    state.error = ''
    try {
      const invite = await invoke<Invitation>('begin_companion_pairing')
      if (state.closed) await cancel(invite.id)
      else state.invitation = invite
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
        state.message = 'Device removed.'
      }
      await refresh()
    } catch {
      state.error = pairing ? 'Could not cancel pairing. Try again.' : 'Could not remove this device. Try again.'
    } finally {
      state.busy = false
    }
  })

  const invitation = state.invitation
  const available = address && new URL(address).pathname === '/'
  if (!available && !state.devices.length && !state.error) return <Slot />
  return (
    <>
      {invitation ? (
        <section class="remote-overview" aria-label="Pair iPhone">
          <div>
            <h2>
              <NavigationIcon name="phone" />
              Pair iPhone
            </h2>
            <p>Scan in the Jukebox iPhone app or paste the pairing link there. This code expires in two minutes.</p>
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
      ) : (
        <Slot />
      )}
      <section class="settings-control-group" aria-label="Paired devices">
        {available && !invitation && (
          <div class="settings-control-row">
            <div>
              <h2>Jukebox for iPhone</h2>
              <p>See what’s playing and up to three upcoming tracks on your phone.</p>
              <Link class="companion-sharing-link" href="/settings/jellyfin/#paired-iphones">
                Manage Jellyfin sharing
              </Link>
            </div>
            <button class="workspace-secondary-action" type="button" onClick$={pair} disabled={state.busy}>
              Pair iPhone
            </button>
          </div>
        )}
        {state.devices.map((device) => (
          <div key={device.id} class="settings-control-row">
            <div>
              <h2>
                <NavigationIcon name="phone" />
                {device.name}
              </h2>
              <p>Paired · Read-only access</p>
            </div>
            <button
              type="button"
              class="workspace-secondary-action"
              disabled={state.busy}
              aria-label={`Remove ${device.name}`}
              onClick$={() => remove(device.id, false)}
            >
              Remove
            </button>
          </div>
        ))}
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
