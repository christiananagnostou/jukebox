export type JellyfinHealth = 'unknown' | 'reachable' | 'unreachable' | 'denied' | 'expired'

export function jellyfinFailureCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

export function connectionWarning(health: JellyfinHealth): string {
  switch (health) {
    case 'unreachable':
      return 'Jellyfin unreachable'
    case 'denied':
      return 'Library access denied'
    case 'expired':
      return 'Jellyfin sign-in required'
    default:
      return ''
  }
}

export class JellyfinConnectionHealth {
  private value: JellyfinHealth = 'unknown'
  private checkedAt = -Infinity
  private pending?: Promise<JellyfinHealth>
  private enabled = false
  private readonly listeners = new Set<(health: JellyfinHealth) => void>()

  constructor(private readonly probe: () => Promise<void>) {}

  subscribe(listener: (value: JellyfinHealth) => void): () => void {
    listener(this.value)
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  configure(enabled: boolean) {
    if (enabled === this.enabled) return
    this.reset()
    this.enabled = enabled
  }

  reset(value: JellyfinHealth = 'unknown') {
    this.enabled = false
    this.pending = undefined
    this.checkedAt = -Infinity
    this.publish(value)
  }

  private publish(value: JellyfinHealth) {
    if (value === this.value) return
    this.value = value
    for (const listener of this.listeners) listener(value)
  }

  check(force = false): Promise<JellyfinHealth> {
    if (this.pending) return this.pending
    if (!this.enabled || (!force && Date.now() - this.checkedAt < 15_000)) return Promise.resolve(this.value)
    const request = this.probe()
      .then<JellyfinHealth, JellyfinHealth>(
        () => 'reachable',
        (error) => {
          const code = jellyfinFailureCode(error)
          if (code === 'expired' || code === 'disconnected') return 'expired'
          return code === 'access_denied' ? 'denied' : 'unreachable'
        }
      )
      .then((result) => {
        if (this.pending === request) {
          this.pending = undefined
          this.checkedAt = Date.now()
          this.publish(result)
        }
        return this.value
      })
    this.pending = request
    return request
  }
}
