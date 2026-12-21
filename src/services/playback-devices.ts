import { listen } from '@tauri-apps/api/event'

import type { PlaybackViewState, Store } from '~/App'
import { jellyfinSong, type JellyfinItem } from '~/jellyfin/model'
import { getErrorMessage } from '~/utils/Errors'

import type { SessionEvent } from './jellyfin'
import { invoke } from './native-command'
import { createPlaybackViewState, readyPlaybackTrack } from './playback-view'

export interface PairedDevice {
  rankingsEnabled?: boolean
  rankingsManagedByPhone?: boolean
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

type DeviceStore = Pick<Store, 'devices' | 'playback'>
type QueueRead = { device: string; item: string | null; next: string[]; retryAt?: number }
const CONNECTION_ERROR = 'Check your device connection.'

// The native decoder, saved queue and playhead always belong to the Mac.
function phoneProjection(store: DeviceStore, local: PlaybackViewState) {
  let queue: QueueRead | undefined
  let tick: ReturnType<typeof setInterval> | undefined
  let anchor = 0

  function stopClock() {
    clearInterval(tick)
    tick = undefined
  }

  function reset() {
    stopClock()
    queue = undefined
    store.playback = local
  }

  async function load(selection: QueueRead, phoneState: string) {
    const tracks = await invoke<JellyfinItem[] | null>('phone_playback_tracks', {
      id: selection.device,
      phoneState,
    }).catch(() => null)
    if (selection !== queue) return
    if (!tracks?.length) {
      selection.retryAt = performance.now() + 2000
      return
    }
    const context = tracks.map((track) => readyPlaybackTrack(jellyfinSong(track)))
    Object.assign(store.playback, {
      current: context[0],
      context,
      currentContextIndex: 0,
      upcomingIndices: Array.from({ length: context.length - 1 }, (_, i) => i + 1),
    })
  }

  function updateQueue(device: string, current: PhonePlayback | null) {
    const item = current?.status === 'stopped' ? null : (current?.itemId ?? null)
    const next = current?.nextItemIds ?? []
    const previous = queue
    const sameTrack = previous && device === previous.device && item === previous.item
    if (sameTrack && next.length === previous.next.length && next.every((id, i) => id === previous.next[i])) {
      if (previous.retryAt === undefined || performance.now() < previous.retryAt) return
    }
    if (!sameTrack) {
      store.playback = createPlaybackViewState()
    } else if (store.playback.current) {
      store.playback.context = [store.playback.current]
      store.playback.upcomingIndices = []
    }
    queue = { device, item, next }
    if (item && current) void load(queue, current.phoneState)
  }

  function project({ selected, current }: DeviceOutput) {
    if (!selected) return reset()
    updateQueue(selected, current)
    const view = store.playback
    if (view.error === CONNECTION_ERROR) view.error = ''
    view.duration = (current?.durationMs ?? 0) / 1000
    view.currentTime = Math.min(view.duration, (current?.positionMs ?? 0) / 1000)
    view.isPaused = current?.status !== 'playing'
    if (view.isPaused) return stopClock()
    anchor = performance.now() - view.currentTime * 1000
    tick ??= setInterval(() => {
      const now = store.playback
      now.currentTime = Math.min(now.duration, (performance.now() - anchor) / 1000)
    }, 250)
  }

  function offline() {
    if (!queue) return
    stopClock()
    store.playback.isPaused = true
    store.playback.error = CONNECTION_ERROR
  }
  return { project, offline, reset }
}

// A read belongs to exactly one session. Notifications received during the
// same read schedule one more check, regardless of the burst size.
type ReadState = 'idle' | 'changing' | 'disposed' | { queued: boolean }

export function bindPlaybackDevices(store: DeviceStore, local: PlaybackViewState) {
  const phone = phoneProjection(store, local)
  let state: ReadState = 'idle'
  let expiry: ReturnType<typeof setTimeout> | undefined

  async function refresh() {
    if (typeof state === 'object') {
      state.queued = true
      return
    }
    if (state !== 'idle') return
    const read = { queued: false }
    state = read
    if (store.devices === null) store.devices = undefined
    try {
      const status = await deviceStatus()
      if (state !== read) return
      store.devices = status
      phone.project(status.output)
      clearTimeout(expiry)
      if (status.output.online.length) expiry = setTimeout(refresh, status.output.pending ? 8100 : 10100)
    } catch {
      if (state !== read) return
      if (!store.devices) store.devices = null
      else phone.offline()
    } finally {
      if (state === read) {
        state = 'idle'
        if (read.queued) void refresh()
      }
    }
  }
  function reset(next: 'changing' | 'idle' | 'disposed') {
    state = next
    clearTimeout(expiry)
    store.devices = undefined
    phone.reset()
  }
  const subscription = listen('companion://devices', refresh)
  void subscription.then(refresh, refresh)
  return {
    refresh,
    sessionChanged(event: SessionEvent) {
      if (state === 'disposed') return
      reset(event === 'changing' ? 'changing' : 'idle')
      if (state === 'idle') void refresh()
    },
    dispose() {
      if (state === 'disposed') return
      reset('disposed')
      void subscription.then((off) => off()).catch(() => undefined)
    },
  }
}
