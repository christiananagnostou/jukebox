import { describe, expect, it, vi } from 'vitest'

import { RecentStatus } from './remote-status'

describe('private listening status cache', () => {
  it('coalesces in-flight status checks and refreshes after expiry or on request', async () => {
    let time = 0
    const request = vi.fn(async () => 'running')
    const status = new RecentStatus(request, () => time)
    expect(status.fresh()).toBeUndefined()
    await Promise.all([status.read(), status.read()])
    expect(status.fresh()).toBe('running')
    expect(await status.read()).toBe('running')
    expect(request).toHaveBeenCalledTimes(1)
    await status.read(true)
    expect(request).toHaveBeenCalledTimes(2)
    time = 15_001
    expect(status.fresh()).toBeUndefined()
    await status.read()
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('prefers the acknowledged status of a mutation over an older read', async () => {
    let release!: (value: string) => void
    const status = new RecentStatus(
      () =>
        new Promise<string>((resolve) => {
          release = resolve
        })
    )
    const old = status.read()
    status.set('stopped')
    release('running')
    await old
    expect(status.fresh()).toBe('stopped')
  })
})
