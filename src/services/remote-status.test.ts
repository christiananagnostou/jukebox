import { describe, expect, it, vi } from 'vitest'

import { invoke } from './native-command'
import { changeListening, listeningStatus, RecentStatus, routeDescription } from './remote-status'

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

  it('uses the active machine, tailnet, port and existing Serve path without rewriting them', () => {
    for (const url of [
      'https://laptop.first.example.test:8443',
      'https://desktop.second.example.test:9443',
      'https://music.example.test/listen/',
    ]) {
      expect(listeningStatus(player, { ...route, url }).address).toBe(url)
    }
  })

  it('only offers an address for a running player on a connected, healthy route', () => {
    expect(listeningStatus(player, route).address).toBe(route.url)
    for (const local of [
      undefined,
      { ...player, enabled: false },
      { ...player, running: false },
      { ...player, error: 'Error' },
    ]) {
      expect(listeningStatus(local, route).address).toBeUndefined()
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
      { ...route, url: 'invalid' },
    ]) {
      expect(listeningStatus(player, remote).address).toBeUndefined()
    }
  })

  it('never requires a separate local step or offers a private start on an unusable route', () => {
    for (const enabled of [false, true]) {
      for (const running of [false, true]) {
        const local = { ...player, enabled, running }
        expect(listeningStatus(local, route).action).toBe(enabled && running ? 'stop' : 'start')
        expect(listeningStatus(local, { ...route, serveConfigured: false, recommendedHttpsPort: 8443 }).action).toBe(
          'start'
        )
        for (const unusable of [
          { ...route, connected: false },
          { ...route, installed: false },
          { ...route, serveConfigured: false },
          { ...route, url: 'invalid' },
          { ...route, error: 'offline' },
        ]) {
          expect(listeningStatus(local, unusable).action).toBeUndefined()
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
    expect(listeningStatus(player, { ...route, installed: false }).title).toBe('Install Tailscale')
    expect(listeningStatus(player, { ...route, connected: false }).title).toBe('Connect to Tailscale')
    const disconnected = { ...route, serveConfigured: false }
    expect(listeningStatus(player, disconnected).title).toBe('No private port available')
    expect(listeningStatus(player, { ...disconnected, recommendedHttpsPort: 8443 }).title).toBe('Ready to connect')
    expect(routeDescription({ ...route, serveManaged: false })).toContain('managed outside Jukebox')
  })
})
