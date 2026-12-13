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

function isPrivatePlayerAddress(value: string) {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/'
}

export function listeningStatus(player?: RemoteAccessStatus, route?: TailscaleStatus) {
  if (!player) return { title: 'Checking the local player…' }
  if (player.error) return { title: 'Local player unavailable', help: player.error }
  if (!player.enabled) return { title: 'Remote listening is off', help: 'Turn on the local player to get started.' }
  if (!player.running) return { title: 'Local player starting', help: 'Check status again in a moment.' }
  if (!route) return { title: 'Checking your private connection…' }
  if (!route.installed)
    return { title: 'Install Tailscale', help: 'Install it on both devices and sign in to the same private network.' }
  if (!route.connected)
    return {
      title: 'Connect to Tailscale',
      help: route.error || 'Open Tailscale on this computer and sign in, then check status again.',
    }
  if (route.error) return { title: 'Check your private connection', help: route.error }
  if (route.serveConfigured) {
    if (!route.url || !isPrivatePlayerAddress(route.url))
      return { title: 'Private address unavailable', help: 'Check status to look up the address again.' }
    return {
      title: 'Private listening is ready',
      address: route.url,
      help: 'Open this address on a device connected to the same Tailscale network.',
    }
  }
  if (!route.recommendedHttpsPort)
    return { title: 'No private port available', help: 'Stop an unused Tailscale endpoint, then check status again.' }
  return {
    title: 'Ready to connect',
    help: 'Start private listening to get an address for your phone or another device.',
  }
}

export function routeDescription(route?: TailscaleStatus) {
  if (!route) return 'Checking Tailscale…'
  if (!route.installed) return 'Not installed'
  if (!route.connected) return 'Disconnected'
  if (route.serveConfigured)
    return route.serveManaged ? 'Private route active' : 'Shared route · managed outside Jukebox'
  if (!route.recommendedHttpsPort) return 'No available route'
  return `Private HTTPS on port ${route.recommendedHttpsPort}. Other routes stay unchanged.`
}

export function playerDescription(player?: RemoteAccessStatus) {
  if (!player) return 'Checking the local player…'
  if (player.error) return 'Turn the player off and on to retry.'
  if (player.running) return 'Local player running'
  return player.enabled ? 'Starting…' : 'Off'
}
