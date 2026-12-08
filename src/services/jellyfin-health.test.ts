import { describe, expect, it, vi } from 'vitest'

import { JellyfinConnectionHealth } from './jellyfin-health'

describe('Jellyfin reachability', () => {
  it('coalesces simultaneous checks and keeps a recent result until an explicit retry', async () => {
    const probe = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce({ code: 'unavailable' })
      .mockResolvedValue(undefined)
    const health = new JellyfinConnectionHealth(probe)
    const seen = vi.fn()
    health.subscribe(seen)
    await health.check(true)
    expect(probe).not.toHaveBeenCalled()
    health.configure(true)
    expect(await Promise.all([health.check(), health.check(true)])).toEqual(['unreachable', 'unreachable'])
    health.configure(true)
    expect(await health.check()).toBe('unreachable')
    expect(await health.check(true)).toBe('reachable')
    expect(probe).toHaveBeenCalledTimes(2)
    expect(seen.mock.calls.flat()).toEqual(['unknown', 'unreachable', 'reachable'])
  })

  it.each(['reachable', 'unreachable'] as const)('ignores a late %s result after switching accounts', async (late) => {
    let finish!: () => void
    const promise = new Promise<void>((resolve, reject) => {
      finish = late === 'reachable' ? resolve : () => reject({ code: 'unavailable' })
    })
    const probe = vi.fn().mockReturnValueOnce(promise).mockResolvedValue(undefined)
    const health = new JellyfinConnectionHealth(probe)
    health.configure(true)
    const previous = health.check()
    health.reset()
    health.configure(true)
    expect(await health.check()).toBe('reachable')
    finish()
    expect(await previous).toBe('reachable')
    expect(await health.check()).toBe('reachable')
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['expired', 'expired'],
    ['disconnected', 'expired'],
    ['access_denied', 'denied'],
  ])('distinguishes %s from network loss', async (code, result) => {
    const health = new JellyfinConnectionHealth(async () => {
      throw { code }
    })
    health.configure(true)
    expect(await health.check()).toBe(result)
  })
})
