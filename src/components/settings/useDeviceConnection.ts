import { $, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'

import type { RemoteAccessStatus, TailscaleStatus } from '~/App'
import { StoreContext } from '~/routes/layout'
import { invoke } from '~/services/native-command'
import {
  changeListening,
  listeningChange,
  listeningStatus,
  privateRouteStatus,
  remotePlayerStatus,
  type ConnectionStatus,
  type ListeningAction,
} from '~/services/remote-status'
import { getErrorMessage } from '~/utils/Errors'

type DeviceConnection = {
  request: number
  player?: RemoteAccessStatus
  route?: TailscaleStatus
  status: ConnectionStatus
  busy: ListeningAction | 'retry' | 'download' | ''
  error: string
}

export function useDeviceConnection() {
  const store = useContext(StoreContext)
  const state = useStore<DeviceConnection>({ request: 0, status: { kind: 'checking' }, busy: '', error: '' })

  const read = $(async (force: boolean) => {
    const request = ++state.request
    const [local, remote] = await Promise.allSettled([remotePlayerStatus.read(force), privateRouteStatus.read(force)])
    if (state.request !== request) return
    if (local.status === 'fulfilled') {
      state.player = local.value
      store.settings.remoteAccessEnabled = local.value.enabled
    }
    state.route = remote.status === 'fulfilled' ? remote.value : undefined
    state.status =
      local.status === 'fulfilled' && remote.status === 'fulfilled'
        ? listeningStatus(local.value, remote.value)
        : { kind: 'setup', title: 'Connection unavailable', help: 'Couldn’t check this computer. Try again.' }
  })

  useVisibleTask$(({ cleanup }) => {
    const onFocus = () => {
      if (!state.busy && state.status.kind !== 'checking') void read(true)
    }
    window.addEventListener('focus', onFocus)
    cleanup(() => window.removeEventListener('focus', onFocus))
    if (listeningChange) {
      void listeningChange.then(
        () => read(false),
        (error) => {
          state.error = getErrorMessage(error)
          return read(true)
        }
      )
    } else void read(false)
  })

  const change = $(async (action: ListeningAction | 'retry' | 'download') => {
    if (state.busy) return
    if (action !== 'download') state.request++
    state.busy = action
    state.error = ''
    try {
      if (action === 'download') await invoke('open_tailscale_download')
      else if (action !== 'retry' && state.player) await changeListening(action, state.player, state.route)
    } catch (error) {
      state.error = getErrorMessage(error) || 'Could not change the connection.'
    } finally {
      if (action !== 'download') await read(action === 'retry' || !!state.error)
      state.busy = ''
    }
  })
  return { state, change }
}
