import { beforeEach, describe, expect, it, vi } from 'vitest'

import { bindCompanionAudio } from './companion-audio'

type Handler = (event: { payload: string }) => Promise<void> | void
const { handlers, take, finish, off } = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  take: vi.fn(),
  finish: vi.fn(),
  off: vi.fn(),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (event: string, callback: Handler) => {
    handlers.set(event, callback)
    return off
  },
}))
vi.mock('./native-command', () => ({
  invoke: async (command: string, args: unknown) => {
    if (command === 'take_companion_audio') return take(args)
    if (command === 'finish_companion_audio') return finish(args)
    throw Error(command)
  },
}))

function emit(event: 'audio' | 'cancel', ticket = 'a') {
  return handlers.get('companion://' + event)!({ payload: ticket })
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('companion renderer tickets', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    handlers.clear()
    take.mockResolvedValue({ type: 'releaseTransfer', generation: 1, trackId: 'song' })
  })

  it.each(['cancel', 'dispose', 'success'])('finishes once when a late renderer returns after %s', async (outcome) => {
    let resolve!: (position: number) => void
    const run = vi.fn(
      (_action: unknown, _signal: AbortSignal) =>
        new Promise<number>((finish) => {
          resolve = finish
        })
    )
    const dispose = bindCompanionAudio(run)
    const first = emit('audio')
    await flush()
    await emit('audio')
    await emit('cancel', 'another')
    expect(run.mock.calls[0][1].aborted).toBe(false)
    if (outcome === 'cancel') await emit('cancel')
    if (outcome === 'dispose') dispose()
    resolve(74000)
    await first
    expect(run).toHaveBeenCalledTimes(1)
    expect(take).toHaveBeenCalledTimes(1)
    expect(finish.mock.calls).toEqual([[{ ticket: 'a', positionMs: outcome === 'success' ? 74000 : null }]])
    dispose()
    await flush()
    expect(off).toHaveBeenCalledTimes(2)
    await emit('audio', 'b')
    expect(take).toHaveBeenCalledTimes(1)
  })

  it('never plays a ticket cancelled during the native claim', async () => {
    const run = vi.fn()
    const dispose = bindCompanionAudio(run)
    const first = emit('audio')
    await emit('cancel')
    await first
    expect(run).not.toHaveBeenCalled()
    expect(finish).toHaveBeenCalledWith({ ticket: 'a', positionMs: null })
    dispose()
  })
})
