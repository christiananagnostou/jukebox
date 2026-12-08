import { DesktopEqualizer } from './desktop-equalizer'

export type AudioTransportEvent =
  | 'durationchange'
  | 'ended'
  | 'error'
  | 'pause'
  | 'play'
  | 'timeupdate'
  | 'waiting'
  | 'stalled'
  | 'playing'
  | 'loadstart'

interface AudioTimeline {
  origin?: number
  duration?: number
}

export interface AudioTransport {
  currentTime: number
  readonly duration: number
  readonly loadedSongId?: string
  muted: boolean
  volume: number
  clear(): void
  load(source: string, songId: string, timeline?: AudioTimeline): void
  canSeekTo?(seconds: number): boolean
  waitForMetadata?(signal: AbortSignal): Promise<void>
  pause(): void
  play(): Promise<void>
  subscribe(event: AudioTransportEvent, listener: () => void): () => void
}

export class BrowserAudioTransport implements AudioTransport {
  private timeline: AudioTimeline = {}
  private playIntent = 0
  readonly equalizer: DesktopEqualizer

  constructor(
    private readonly element: HTMLAudioElement,
    onEqualizerAvailability?: (available: boolean) => void
  ) {
    element.crossOrigin = 'anonymous'
    this.equalizer = new DesktopEqualizer(element, onEqualizerAvailability)
  }

  private get hasCurrentMetadata(): boolean {
    return !!this.loadedSongId && this.element.currentSrc === this.element.src && this.element.readyState >= 1
  }

  get currentTime(): number {
    return (this.timeline.origin ?? 0) + this.element.currentTime
  }

  set currentTime(value: number) {
    this.element.currentTime = Math.max(0, value - (this.timeline.origin ?? 0))
  }

  get duration(): number {
    return this.timeline.duration || this.element.duration
  }

  get loadedSongId(): string | undefined {
    return this.element.dataset.loadedSongId
  }

  get muted(): boolean {
    return this.equalizer.muted
  }

  set muted(value: boolean) {
    this.equalizer.muted = value
  }

  get volume(): number {
    return this.equalizer.volume
  }

  set volume(value: number) {
    this.equalizer.volume = value
  }

  load(source: string, songId: string, timeline: AudioTimeline = {}): void {
    this.playIntent++
    this.timeline = timeline
    this.element.src = source
    this.element.dataset.loadedSongId = songId
    this.element.load()
  }

  canSeekTo(seconds: number): boolean {
    const relative = seconds - (this.timeline.origin ?? 0)
    const seekable = this.element.seekable
    for (let i = 0; i < seekable.length; i++) {
      if (relative >= seekable.start(i) && relative <= seekable.end(i)) return true
    }
    return false
  }

  waitForMetadata(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason)
    if (this.hasCurrentMetadata) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const clean = () => {
        clearTimeout(timeout)
        this.element.removeEventListener('loadedmetadata', loaded)
        this.element.removeEventListener('error', failed)
        signal.removeEventListener('abort', aborted)
      }
      const loaded = () => {
        if (!this.hasCurrentMetadata) return
        clean()
        resolve()
      }
      const failed = () => {
        clean()
        reject(new Error('Audio metadata did not load.'))
      }
      const aborted = () => {
        clean()
        reject(signal.reason)
      }
      const timeout = setTimeout(failed, 10_000)
      this.element.addEventListener('loadedmetadata', loaded)
      this.element.addEventListener('error', failed)
      signal.addEventListener('abort', aborted, { once: true })
    })
  }

  async play(): Promise<void> {
    const intent = ++this.playIntent
    const ready = this.equalizer.prepareForPlayback()
    if (ready) await ready
    if (this.playIntent === intent) await this.element.play()
  }

  pause(): void {
    this.playIntent++
    this.element.pause()
  }

  subscribe(event: AudioTransportEvent, listener: () => void): () => void {
    const current = () => {
      // WebKit can still expose the outgoing resource's clock after src changes.
      if ((event === 'timeupdate' || event === 'durationchange' || event === 'ended') && !this.hasCurrentMetadata)
        return
      if ((event === 'ended' && !this.element.ended) || (event === 'error' && !this.element.error)) return
      listener()
    }
    this.element.addEventListener(event, current)
    return () => this.element.removeEventListener(event, current)
  }

  clear(): void {
    this.pause()
    this.timeline = {}
    this.element.removeAttribute('src')
    delete this.element.dataset.loadedSongId
    this.element.load()
  }
}
