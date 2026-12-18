import { listen } from '@tauri-apps/api/event'

import type { PlaybackViewState, Store } from '~/App'
import { jellyfinSong, type JellyfinItem } from '~/jellyfin/model'
import { getErrorMessage } from '~/utils/Errors'

import { invoke } from './native-command'
import { createPlaybackViewState, readyPlaybackTrack } from './playback-view'

export interface PairedDevice {
  id: string
  name: string
}

interface PhonePlayback {
  phoneState: string
  status: 'playing' | 'paused' | 'stopped'
  positionMs: number | null
  durationMs: number | null
  title: string | null
  artist: string | null
  itemId: string | null
  nextItemIds: string[]
  hasMore: boolean
}

export interface DeviceOutput {
  online: string[]
  selected: string | null
  pending: string | null
  error: string | null
  current: PhonePlayback | null
}

export interface DeviceStatus {
  devices: PairedDevice[]
  output: DeviceOutput
  pendingId: string | null
  signedIn: boolean
}

type PhoneCommand =
  | { action: 'play' | 'pause' | 'next' | 'previous' }
  | { action: 'seek'; positionMs: number }
  | { action: 'playItems' | 'append'; trackIds: string[] }

const deviceStatus = () => invoke<DeviceStatus>('companion_status')
export const chooseDevice = (id: string, output: 'phone' | 'desktop') =>
  invoke<void>('request_playback_device', { choice: { id, output } })

export async function sendPhoneCommand(
  store: { readonly output?: DeviceOutput; readonly activeView?: PlaybackViewState },
  command: PhoneCommand
) {
  const id = store.output?.selected
  const view = store.activeView
  if (!id || !view) return
  view.error = ''
  try {
    await invoke('request_playback_device', { choice: { id, ...command } })
  } catch (error) {
    if (store.output?.selected === id) view.error = getErrorMessage(error) || 'Open Jukebox on your iPhone.'
  }
}

// Keep the native decoder's snapshot intact. The phone projection is temporary
// and must never be saved as a local queue or observed by the Mac audio clock.
export function bindPlaybackDevices(store: Store, local: PlaybackViewState) {
  let disposed = false
  let revision = 0
  let expiry: ReturnType<typeof setTimeout> | undefined
  let tick: ReturnType<typeof setInterval> | undefined
  let selection = ''
  let changingSession = false
  let refreshing = false
  let dirty = false
  let anchor = 0
  const reset = () => {
    selection = ''
    clearInterval(tick)
    tick = undefined
    store.playback = local
  }
  const project = (status: DeviceStatus) => {
    const { selected, current, pending, online } = status.output
    store.devices = status
    clearTimeout(expiry)
    if (online.length) expiry = setTimeout(refresh, pending ? 8100 : 10100)
    if (!selected) return reset()
    const playing = current?.status === 'playing'
    const item = current?.status !== 'stopped' && current?.itemId
    const key = JSON.stringify([selected, item, current?.nextItemIds])
    if (key !== selection) {
      selection = key
      store.playback = createPlaybackViewState()
      if (item && current) {
        const epoch = revision
        const view = store.playback
        void invoke<JellyfinItem[] | null>('phone_playback_tracks', { id: selected, phoneState: current.phoneState })
          .then((tracks) => {
            if (disposed || revision !== epoch || key !== selection || view !== store.playback || !tracks?.length)
              return
            const context = tracks.map((track) => readyPlaybackTrack(jellyfinSong(track)))
            Object.assign(store.playback, {
              current: context[0],
              context,
              currentContextIndex: 0,
              upcomingIndices: context.slice(1).map((_, i) => i + 1),
            })
          })
          .catch(() => undefined)
      }
    }
    const view = store.playback
    view.duration = (current?.durationMs ?? 0) / 1000
    view.currentTime = Math.min(view.duration, (current?.positionMs ?? 0) / 1000)
    view.isPaused = !playing
    anchor = performance.now() - view.currentTime * 1000
    if (!playing) {
      clearInterval(tick)
      tick = undefined
    } else if (!tick) {
      tick = setInterval(() => {
        const now = store.playback
        now.currentTime = Math.min(now.duration, (performance.now() - anchor) / 1000)
      }, 250)
    }
  }
  async function refresh() {
    if (disposed || changingSession) return
    if (refreshing) {
      dirty = true
      return
    }
    refreshing = true
    if (store.devices === null) store.devices = undefined
    const epoch = revision
    try {
      const status = await deviceStatus()
      if (!disposed && epoch === revision) project(status)
    } catch {
      if (disposed || epoch !== revision) return
      if (!store.devices) store.devices = null
      else if (store.devices.output.selected) {
        clearInterval(tick)
        tick = undefined
        store.playback.isPaused = true
        store.playback.error = 'Check your device connection.'
      }
    } finally {
      refreshing = false
      if (dirty) {
        dirty = false
        void refresh()
      }
    }
  }
  const subscription = listen('companion://devices', refresh)
  void subscription.then(refresh, refresh)
  return {
    refresh,
    sessionChanged(event: 'changing' | 'settled' | 'expired') {
      revision++
      changingSession = event === 'changing'
      clearTimeout(expiry)
      store.devices = undefined
      reset()
      if (!changingSession) void refresh()
    },
    dispose() {
      disposed = true
      clearTimeout(expiry)
      clearInterval(tick)
      void subscription.then((off) => off()).catch(() => undefined)
    },
  }
}
