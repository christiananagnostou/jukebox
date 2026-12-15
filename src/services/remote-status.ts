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

export type ListeningAction = 'start' | 'stop' | 'toggle-server'

async function setServer(enabled: boolean) {
  const player = await invoke<RemoteAccessStatus>('set_remote_access_enabled', { enabled })
  remotePlayerStatus.set(player)
  if (enabled && (!player.running || player.error)) throw new Error(player.error || 'Could not start the local server.')
}

async function updateListening(action: ListeningAction, player: RemoteAccessStatus, route?: TailscaleStatus) {
  if (action === 'toggle-server') return setServer(!player.enabled)
  if (!route) throw new Error('Check Tailscale status and try again.')
  if (action === 'stop') {
    // A shared Serve endpoint can host other apps. Only stop our local server in that case.
    if (route.serveManaged) privateRouteStatus.set(await invoke<TailscaleStatus>('stop_tailscale_serve'))
    if (player.enabled || player.running) await setServer(false)
    return
  }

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

function isPrivatePlayerAddress(value: string) {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
}

export function listeningStatus(
  player?: RemoteAccessStatus,
  route?: TailscaleStatus
): {
  title: string
  help?: string
  action?: 'start' | 'stop'
  address?: string
} {
  if (!player || !route) return { title: 'Checking connection…' }
  if (!route.installed)
    return { title: 'Install Tailscale', help: 'Install it on both devices and sign in to the same private network.' }
  if (!route.connected)
    return {
      title: 'Connect to Tailscale',
      help: route.error || 'Open Tailscale on this computer and sign in, then check status again.',
    }
  if (route.error) return { title: 'Check your private connection', help: route.error }
  if (route.serveConfigured && (!route.url || !isPrivatePlayerAddress(route.url)))
    return { title: 'Private address unavailable', help: 'Check status to look up the address again.' }
  if (!route.serveConfigured && !route.recommendedHttpsPort)
    return { title: 'No private port available', help: 'Stop an unused Tailscale endpoint, then check status again.' }
  if (player.error) return { title: 'Local server unavailable', help: player.error, action: 'start' }
  if (player.enabled && player.running && route.serveConfigured) {
    return {
      title: 'Private listening is ready',
      action: 'stop',
      address: route.url,
      help: 'Open this address on a device connected to the same Tailscale network.',
    }
  }
  return {
    title: 'Ready to connect',
    action: 'start',
    help: 'Share your music with devices on your Tailscale network.',
  }
}

export function routeDescription(route?: TailscaleStatus) {
  if (!route) return 'Checking Tailscale…'
  if (!route.installed) return 'Not installed'
  if (!route.connected) return 'Disconnected'
  if (route.error) return 'Connection unavailable'
  if (route.serveConfigured)
    return route.serveManaged ? 'Private route active' : 'Shared route · managed outside Jukebox'
  if (!route.recommendedHttpsPort) return 'No available route'
  return `Private HTTPS on port ${route.recommendedHttpsPort}. Other routes stay unchanged.`
}
