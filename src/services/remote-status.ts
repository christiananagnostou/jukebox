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
    const cached = force ? undefined : this.fresh()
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
