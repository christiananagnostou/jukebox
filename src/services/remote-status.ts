import type { RemoteAccessStatus, TailscaleStatus } from '~/App'
import { invoke } from '~/services/native-command'

const STATUS_LIFETIME_MS = 15_000

export class RecentStatus<T> {
  private snapshot?: { status: T; expires: number }
  private pending?: Promise<T>

  constructor(
    private readonly requestStatus: () => Promise<T>,
    private readonly now = Date.now
  ) {}

  fresh(): T | undefined {
    if (this.snapshot && this.snapshot.expires > this.now()) return this.snapshot.status
  }

  set(status: T): void {
    this.pending = undefined
    this.snapshot = { status, expires: this.now() + STATUS_LIFETIME_MS }
  }

  read(force = false): Promise<T> {
    if (this.pending) return this.pending
    if (force) this.snapshot = undefined
    const cached = this.fresh()
    if (cached !== undefined) return Promise.resolve(cached)
    const request = this.requestStatus()
      .then((status) => {
        if (this.pending === request) this.set(status)
        return status
      })
      .finally(() => {
        if (this.pending === request) this.pending = undefined
      })
    this.pending = request
    return request
  }
}

export const remotePlayerStatus = new RecentStatus(() => invoke<RemoteAccessStatus>('get_remote_access_status'))
export const privateRouteStatus = new RecentStatus(() => invoke<TailscaleStatus>('get_tailscale_status'))

export type ListeningAction = 'start' | 'stop'

async function setServer(enabled: boolean) {
  const player = await invoke<RemoteAccessStatus>('set_remote_access_enabled', { enabled })
  remotePlayerStatus.set(player)
  if (enabled && (!player.enabled || !player.running || player.error))
    throw new Error(player.error || 'Could not accept connections.')
}

async function updateListening(action: ListeningAction, player: RemoteAccessStatus, route?: TailscaleStatus) {
  if (action === 'stop') {
    // A shared Serve endpoint can host other apps. Only stop our local server in that case.
    if (route?.serveManaged) privateRouteStatus.set(await invoke<TailscaleStatus>('stop_tailscale_serve'))
    if (player.enabled || player.running) await setServer(false)
    return
  }

  if (listeningStatus(player, route).kind !== 'offline' || !route)
    throw new Error('Check the connection and try again.')
  if (!player.enabled || !player.running || player.error) await setServer(true)
  if (route.serveConfigured) return
  try {
    privateRouteStatus.set(await invoke<TailscaleStatus>('start_tailscale_serve'))
  } catch (error) {
    // Undo only the server we started. Leave an existing listener alone.
    if (!player.enabled && !player.running) await setServer(false)
    throw error
  }
}

// Navigating away and back during startup must join the change, not restore a stale address.
export let listeningChange: Promise<void> | undefined
export function changeListening(action: ListeningAction, player: RemoteAccessStatus, route?: TailscaleStatus) {
  listeningChange ??= updateListening(action, player, route).finally(() => {
    listeningChange = undefined
  })
  return listeningChange
}

export type ConnectionStatus =
  | { kind: 'checking' }
  | { kind: 'setup'; title: string; help: string; download?: boolean }
  | { kind: 'offline' }
  | { kind: 'online'; address: string }

export function listeningStatus(player?: RemoteAccessStatus, route?: TailscaleStatus): ConnectionStatus {
  if (!player || !route) return { kind: 'checking' }
  if (!route.installed)
    return {
      kind: 'setup',
      title: 'Install Tailscale',
      help: 'Join the same private Tailscale network on this computer and your iPhone.',
      download: true,
    }
  if (!route.connected)
    return {
      kind: 'setup',
      title: 'Connect to Tailscale',
      help: 'Open Tailscale and connect both devices to the same private network.',
    }
  if (route.error) return { kind: 'setup', title: 'Connection unavailable', help: route.error }
  if (!route.serveConfigured) {
    if (route.recommendedHttpsPort) return { kind: 'offline' }
    return {
      kind: 'setup',
      title: 'No private port available',
      help: 'Stop an unused Tailscale endpoint and try again.',
    }
  }
  const url = route.url && URL.canParse(route.url) ? new URL(route.url) : null
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    return {
      kind: 'setup',
      title: 'Private address unavailable',
      help: 'Check the Tailscale connection and try again.',
    }
  if (url.pathname !== '/')
    return {
      kind: 'setup',
      title: 'Can’t pair on a shared path',
      help: 'Pairing needs a dedicated HTTPS address. Your existing shared route was left in place.',
    }
  if (!player.enabled || !player.running || player.error) return { kind: 'offline' }
  return { kind: 'online', address: url.origin }
}
