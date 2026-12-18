import { describe, expect, it, vi } from 'vitest'

import { invoke } from './native-command'
import { changeListening, listeningStatus, RecentStatus } from './remote-status'

vi.mock('./native-command', () => ({ invoke: vi.fn() }))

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

it('drops a previously ready route if a forced status check fails', async () => {
  const status = new RecentStatus<{ ready: boolean }>(async () => {
    throw new Error('offline')
  })
  status.set({ ready: true })
  await expect(status.read(true)).rejects.toThrow('offline')
  expect(status.fresh()).toBeUndefined()
})

describe('remote listening setup', () => {
  const player = { enabled: true, running: true, port: 45321, url: 'http://127.0.0.1:45321' }
  const route = {
    connected: true,
    installed: true,
    serveManaged: true,
    serveConfigured: true,
    url: 'https://music.example.test:8443',
  }

  it('keeps the verified HTTPS origin and port for each machine', () => {
    for (const url of [
      'https://laptop.first.example.test:8443',
      'https://desktop.second.example.test:9443',
      'https://music.example.test/',
    ]) {
      expect(listeningStatus(player, { ...route, url })).toEqual({ kind: 'online', address: new URL(url).origin })
    }
  })

  it('only offers an address for a running player on a connected, healthy route', () => {
    expect(listeningStatus(player, route)).toEqual({ kind: 'online', address: route.url })
    for (const local of [
      undefined,
      { ...player, enabled: false },
      { ...player, running: false },
      { ...player, error: 'Error' },
    ]) {
      expect(listeningStatus(local, route)).not.toHaveProperty('address')
    }
    for (const remote of [
      undefined,
      { ...route, installed: false },
      { ...route, connected: false },
      { ...route, error: 'Error' },
      { ...route, serveConfigured: false },
      { ...route, url: undefined },
      { ...route, url: 'http://music.example.test' },
      { ...route, url: 'https://music.example.test/?token=private' },
      { ...route, url: 'https://user@music.example.test' },
      { ...route, url: 'https://music.example.test/listen/' },
      { ...route, url: 'https://music.example.test/#fragment' },
      { ...route, url: 'invalid' },
    ]) {
      expect(listeningStatus(player, remote)).not.toHaveProperty('address')
    }
  })

  it('never requires a separate local step or offers a private start on an unusable route', () => {
    for (const enabled of [false, true]) {
      for (const running of [false, true]) {
        const local = { ...player, enabled, running }
        expect(listeningStatus(local, route).kind).toBe(enabled && running ? 'online' : 'offline')
        expect(listeningStatus(local, { ...route, serveConfigured: false, recommendedHttpsPort: 8443 }).kind).toBe(
          'offline'
        )
        for (const unusable of [
          { ...route, connected: false },
          { ...route, installed: false },
          { ...route, serveConfigured: false },
          { ...route, url: 'invalid' },
          { ...route, error: 'offline' },
        ]) {
          expect(listeningStatus(local, unusable).kind).toBe('setup')
        }
      }
    }
  })

  it('joins rapid starts and waits for a running server before requesting a private route', async () => {
    const command = vi.mocked(invoke).mockReset()
    const local = { ...player, enabled: false, running: false }
    const disconnected = { ...route, serveConfigured: false, recommendedHttpsPort: 8443 }
    let ready!: (value: typeof player) => void
    command
      .mockReturnValueOnce(
        new Promise<typeof player>((resolve) => {
          ready = resolve
        })
      )
      .mockResolvedValueOnce(route)
    const start = changeListening('start', local, disconnected)
    expect(changeListening('start', local, disconnected)).toBe(start)
    expect(command).toHaveBeenCalledTimes(1)
    ready(player)
    await start
    expect(command.mock.calls).toEqual([['set_remote_access_enabled', { enabled: true }], ['start_tailscale_serve']])
  })

  it('does not start routing on a failed server or stop a server after a failed route stop', async () => {
    const command = vi.mocked(invoke).mockReset().mockRejectedValue(new Error('failed'))
    await expect(
      changeListening(
        'start',
        { ...player, enabled: false, running: false },
        { ...route, serveConfigured: false, recommendedHttpsPort: 8443 }
      )
    ).rejects.toThrow('failed')
    await expect(changeListening('stop', player, route)).rejects.toThrow('failed')
    expect(command.mock.calls).toEqual([['set_remote_access_enabled', { enabled: true }], ['stop_tailscale_serve']])
  })

  it('distinguishes installation, sign-in, port conflicts and availability', () => {
    expect(listeningStatus(player, { ...route, installed: false })).toMatchObject({
      title: 'Install Tailscale',
      download: true,
    })
    expect(listeningStatus(player, { ...route, connected: false })).toMatchObject({ title: 'Connect to Tailscale' })
    const disconnected = { ...route, serveConfigured: false }
    expect(listeningStatus(player, disconnected)).toMatchObject({ title: 'No private port available' })
    expect(listeningStatus(player, { ...disconnected, recommendedHttpsPort: 8443 }).kind).toBe('offline')
  })

  it('does not open the listener on a missing, invalid or shared-path route', async () => {
    const command = vi.mocked(invoke).mockReset()
    const local = { ...player, enabled: false, running: false }
    for (const unavailable of [
      undefined,
      { ...route, installed: false },
      { ...route, connected: false },
      { ...route, url: route.url + '/other' },
    ]) {
      await expect(changeListening('start', local, unavailable)).rejects.toThrow('Check the connection')
    }
    expect(command).not.toHaveBeenCalled()
  })

  it('can still take the listener offline when Tailscale is unavailable', async () => {
    const command = vi
      .mocked(invoke)
      .mockReset()
      .mockResolvedValue({ ...player, enabled: false, running: false })
    await changeListening('stop', player, undefined)
    expect(command.mock.calls).toEqual([['set_remote_access_enabled', { enabled: false }]])
  })

  it('rolls back only a new listener if starting its private route fails', async () => {
    const command = vi.mocked(invoke).mockReset()
    const local = { ...player, enabled: false, running: false }
    const connection = { ...route, serveConfigured: false, serveManaged: false, recommendedHttpsPort: 8443 }
    command.mockResolvedValueOnce(player).mockRejectedValueOnce(new Error('failed')).mockResolvedValueOnce(local)
    await expect(changeListening('start', local, connection)).rejects.toThrow('failed')
    expect(command.mock.calls).toEqual([
      ['set_remote_access_enabled', { enabled: true }],
      ['start_tailscale_serve'],
      ['set_remote_access_enabled', { enabled: false }],
    ])
    command.mockReset().mockRejectedValueOnce(new Error('failed'))
    await expect(changeListening('start', player, connection)).rejects.toThrow('failed')
    expect(command.mock.calls).toEqual([['start_tailscale_serve']])
  })
})
