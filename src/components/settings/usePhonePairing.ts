import { $, useContext, useStore, useTask$, useVisibleTask$ } from '@builder.io/qwik'

import { StoreContext } from '~/routes/layout'
import { invoke } from '~/services/native-command'
import { getErrorMessage } from '~/utils/Errors'

import type { useDeviceConnection } from './useDeviceConnection'

type Invitation = { id: string; uri: string }
const cancel = (id: string) => invoke<void>('cancel_companion_pairing', { id })

export function usePhonePairing({ state: connection, change }: ReturnType<typeof useDeviceConnection>) {
  const store = useContext(StoreContext)
  const state = useStore({
    invitation: undefined as (Invitation & { origin: string; knownIds: string[] }) | undefined,
    busy: false,
    message: '',
    error: '',
    closed: false,
  })

  useTask$(({ track }) => {
    const invitation = track(() => state.invitation)
    if (!invitation) return
    const status = track(() => store.devices)
    const route = track(() => connection.status)
    if (!status?.signedIn || route.kind !== 'online' || invitation.origin !== route.address) {
      void cancel(invitation.id).catch(() => undefined)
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
    if (state.busy || connection.busy || !store.devices?.signedIn) return
    state.busy = true
    state.message = ''
    state.error = ''
    try {
      if (connection.status.kind === 'offline') await change('start')
      if (state.closed || connection.status.kind !== 'online' || !store.devices?.signedIn) return
      const origin = connection.status.address
      const knownIds = store.devices.devices.map((device) => device.id)
      const invite = await invoke<Invitation>('begin_companion_pairing')
      if (new URL(invite.uri).searchParams.get('origin') !== origin) {
        await cancel(invite.id).catch(() => undefined)
        throw new Error('The private address changed. Try pairing again.')
      }
      if (
        state.closed ||
        !store.devices?.signedIn ||
        connection.status.kind !== 'online' ||
        connection.status.address !== origin
      )
        await cancel(invite.id)
      else state.invitation = { ...invite, origin, knownIds }
    } catch (error) {
      state.error = getErrorMessage(error) || 'Could not create a pairing code.'
      if (!state.closed) await change('retry')
    } finally {
      state.busy = false
    }
  })

  const shareRankings = $(async (id: string, enabled: boolean) => {
    if (state.busy) return
    state.busy = true
    state.error = ''
    state.message = ''
    try {
      await invoke<void>('set_companion_rankings', { id, enabled })
      state.message = enabled
        ? 'Turn on Share rankings on iPhone by tapping the sync status in Listening.'
        : 'Shared rankings cleared on this computer.'
    } catch {
      state.error = 'Could not change sharing. Try again.'
    } finally {
      state.busy = false
    }
  })

  const remove = $(async (deviceId?: string) => {
    if (state.busy) return
    state.busy = true
    state.message = ''
    try {
      if (deviceId) {
        await invoke<void>('revoke_companion', { id: deviceId })
        state.message = 'iPhone unpaired.'
      } else if (state.invitation) {
        await cancel(state.invitation.id)
        state.invitation = undefined
      }
      state.error = ''
    } catch {
      state.error = deviceId ? 'Could not remove this device. Try again.' : 'Could not cancel pairing. Try again.'
    } finally {
      state.busy = false
    }
  })

  const copy = $(async () => {
    const invite = state.invitation
    if (!invite) return
    state.error = ''
    state.message = ''
    try {
      await navigator.clipboard.writeText(invite.uri)
      if (state.invitation?.id === invite.id) state.message = 'Pairing link copied.'
    } catch {
      if (state.invitation?.id === invite.id) state.error = 'Could not copy. Scan the code instead.'
    }
  })

  return { state, pair, remove, copy, shareRankings }
}
