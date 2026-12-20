import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Store } from '~/App'

import { bindPlaybackDevices, type DeviceStatus } from './playback-devices'
import { createPlaybackViewState } from './playback-view'

const { status, metadata, unsubscribe } = vi.hoisted(() => ({
  status: vi.fn<() => Promise<DeviceStatus>>(),
  metadata: vi.fn(),
  unsubscribe: vi.fn(),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => unsubscribe }))
vi.mock('./native-command', () => ({
  invoke(command: string, args: unknown) {
    if (command === 'companion_status') return status()
    if (command === 'phone_playback_tracks') return metadata(args)
    throw new Error(command)
  },
}))

const track = (id: string) => ({ id, name: id, kind: 'tracks' })
function phone(itemId = 'a', nextItemIds = ['b', 'a'], phoneState = '1'): DeviceStatus {
  return {
    signedIn: true,
    devices: [{ id: 'phone', name: 'Phone' }],
    pendingId: null,
    output: {
      online: ['phone'],
      selected: 'phone',
      pending: null,
      error: null,
      current: {
        status: 'playing',
        positionMs: 8500,
        durationMs: 10000,
        title: 'Track',
        artist: 'Artist',
        phoneState,
        itemId,
        nextItemIds,
        hasMore: false,
      },
    },
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const flush = () => vi.advanceTimersByTimeAsync(0)
async function start() {
  const local = createPlaybackViewState()
  const store: Pick<Store, 'playback' | 'devices'> = { playback: local }
  const devices = bindPlaybackDevices(store, local)
  await flush()
  return { devices, store, local }
}

describe('paired playback', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetAllMocks()
    status.mockResolvedValue(phone())
    metadata.mockResolvedValue(['a', 'b', 'a'].map(track))
  })
  afterEach(() => vi.useRealTimers())

  it('keeps repeats and a bounded phone clock without touching the desktop clock', async () => {
    const { devices, store, local } = await start()
    const projected = store.playback
    for (let n = 0; n < 20; n++) {
      status.mockResolvedValueOnce(phone('a', ['b', 'a'], String(n)))
      await devices.refresh()
    }
    expect(metadata).toHaveBeenCalledTimes(1)
    expect(projected.context.map((t) => t.id)).toEqual(['a', 'b', 'a'])
    expect(projected.upcomingIndices).toEqual([1, 2])
    await vi.advanceTimersByTimeAsync(2000)
    expect(projected.currentTime).toBe(10)
    expect(local.currentTime).toBe(0)
    const desktop = phone()
    desktop.output.selected = desktop.output.current = null
    status.mockResolvedValue(desktop)
    await devices.refresh()
    expect(store.playback).toBe(local)
    devices.dispose()
    await flush()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('coalesces 50 notifications during one active read into a single follow-up', async () => {
    const held = deferred<DeviceStatus>()
    status.mockReturnValueOnce(held.promise)
    const { devices, store } = await start()
    for (let i = 0; i < 50; i++) void devices.refresh()
    expect(status).toHaveBeenCalledTimes(1)
    held.resolve(phone())
    await flush()
    expect(status).toHaveBeenCalledTimes(2)
    expect(metadata).toHaveBeenCalledTimes(1)
    expect(store.playback.current?.id).toBe('a')
    devices.dispose()
  })

  it('discards stale status and queued reads on account change', async () => {
    const held = deferred<DeviceStatus>()
    status.mockReturnValueOnce(held.promise)
    const { devices, store, local } = await start()
    for (let i = 0; i < 50; i++) void devices.refresh()
    devices.sessionChanged('changing')
    held.resolve(phone())
    await flush()
    expect(store.devices).toBeUndefined()
    expect(store.playback).toBe(local)
    expect(status).toHaveBeenCalledTimes(1)
    devices.sessionChanged('settled')
    await flush()
    expect(status).toHaveBeenCalledTimes(2)
    expect(metadata).toHaveBeenCalledTimes(1)
    devices.dispose()
  })

  it('ignores old metadata after unpair, reselect or disposal even when the IDs match', async () => {
    for (const event of ['unpair', 'reselect', 'dispose']) {
      const held = deferred<unknown[]>()
      metadata.mockReturnValueOnce(held.promise)
      const { devices, store } = await start()
      if (event === 'dispose') devices.dispose()
      else devices.sessionChanged('changing')
      if (event === 'reselect') devices.sessionChanged('settled')
      await flush()
      held.resolve([track('old')])
      await flush()
      expect(store.playback.current?.id).toBe(event === 'reselect' ? 'a' : undefined)
      devices.dispose()
    }
  })

  it('recovers a failed metadata request on a later heartbeat and clears a recovered connection error', async () => {
    metadata.mockRejectedValueOnce(new Error('offline'))
    const { devices, store } = await start()
    expect(store.playback.current).toBeUndefined()
    status.mockRejectedValueOnce(new Error('offline'))
    await devices.refresh()
    expect(store.playback.isPaused).toBe(true)
    expect(store.playback.error).not.toBe('')
    await vi.advanceTimersByTimeAsync(2500)
    await devices.refresh()
    await flush()
    expect(store.playback.error).toBe('')
    expect(store.playback.current?.id).toBe('a')
    expect(metadata).toHaveBeenCalledTimes(2)
    devices.dispose()
  })

  it('keeps the current track visible while refreshing a changed queue and rejects late results', async () => {
    const { devices, store } = await start()
    const held = deferred<unknown[]>()
    metadata.mockReturnValueOnce(held.promise)
    status.mockResolvedValue(phone('a', ['c']))
    await devices.refresh()
    expect(store.playback.current?.id).toBe('a')
    expect(store.playback.upcomingIndices).toEqual([])
    status.mockResolvedValue(phone('a', ['d']))
    metadata.mockResolvedValue([track('a'), track('d')])
    await devices.refresh()
    await flush()
    held.resolve([track('a'), track('c')])
    await flush()
    expect(store.playback.context.map((t) => t.id)).toEqual(['a', 'd'])
    devices.dispose()
  })
})
