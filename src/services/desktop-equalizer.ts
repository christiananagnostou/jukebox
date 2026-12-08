export const EQUALIZER_PRESETS = {
  off: { label: 'Off', bands: [0, 0, 0] },
  'bass-boost': { label: 'Bass Boost', bands: [5, 0, 0] },
  'vocal-clarity': { label: 'Vocal Clarity', bands: [-2, 3, -1] },
  warm: { label: 'Warm', bands: [2, 0, -2] },
  bright: { label: 'Bright', bands: [-1, 0, 3.5] },
} as const

export type EqualizerPreset = keyof typeof EQUALIZER_PRESETS
export const EQUALIZER_STORAGE_KEY = 'jukebox.desktop.equalizer.v1'
const RAMP_SECONDS = 0.015

export function equalizerPreset(value: string | null): EqualizerPreset {
  return value && Object.hasOwn(EQUALIZER_PRESETS, value) ? (value as EqualizerPreset) : 'off'
}

function connectEqualizer(context: AudioContext, element: HTMLAudioElement, level: number) {
  const filter = (type: BiquadFilterType, frequency: number) => {
    const node = context.createBiquadFilter()
    node.type = type
    node.frequency.value = frequency
    node.gain.value = 0
    return node
  }
  const bass = filter('lowshelf', 180)
  const presence = filter('peaking', 2000)
  presence.Q.value = 0.8
  const treble = filter('highshelf', 4500)
  const output = context.createGain()
  output.gain.value = level
  bass.connect(presence).connect(treble).connect(output).connect(context.destination)
  // Creating the source transfers output away from the media element.
  // Finish building the destination before making that handoff.
  context.createMediaElementSource(element).connect(bass)

  let headroom = 1
  const setLevel = (volume: number) => output.gain.setTargetAtTime(volume * headroom, context.currentTime, RAMP_SECONDS)
  const setPreset = (preset: EqualizerPreset, volume: number) => {
    const gains = EQUALIZER_PRESETS[preset].bands
    const now = context.currentTime
    for (const [index, node] of [bass, presence, treble].entries()) {
      node.gain.setTargetAtTime(gains[index], now, RAMP_SECONDS)
    }
    const headroomDb = gains.reduce<number>((boost, db) => boost + Math.max(0, db), 0)
    headroom = 10 ** (-headroomDb / 20)
    setLevel(volume)
  }
  return { setLevel, setPreset }
}

type OutputState =
  | { kind: 'idle' | 'direct' | 'disposed' }
  | { kind: 'opening'; context: AudioContext; ready: Promise<void> }
  | { kind: 'connected'; context: AudioContext; graph: ReturnType<typeof connectEqualizer> }

export class DesktopEqualizer {
  private preset: EqualizerPreset = 'off'
  private output: OutputState = { kind: 'idle' }
  private volumeLevel = 1
  private isMuted = false

  constructor(
    private readonly element: HTMLAudioElement,
    private readonly onAvailability?: (available: boolean) => void
  ) {}

  get volume() {
    return this.volumeLevel
  }
  set volume(value: number) {
    if (value === this.volumeLevel) return
    this.volumeLevel = value
    if (this.output.kind === 'connected') this.output.graph.setLevel(this.level)
    else this.element.volume = value
  }

  get muted() {
    return this.isMuted
  }
  set muted(value: boolean) {
    if (value === this.isMuted) return
    this.isMuted = value
    if (this.output.kind === 'connected') this.output.graph.setLevel(this.level)
    else this.element.muted = value
  }

  private get level() {
    return this.isMuted ? 0 : this.volumeLevel
  }

  setPreset(preset: EqualizerPreset) {
    this.preset = preset
    if (this.output.kind === 'connected') this.output.graph.setPreset(preset, this.level)
    if (this.output.kind === 'direct' && preset !== 'off') this.onAvailability?.(false)
  }

  prepareForPlayback(): Promise<void> | undefined {
    const output = this.output
    if (output.kind === 'connected') return output.context.state === 'running' ? undefined : output.context.resume()
    if (output.kind === 'opening') return output.ready
    if (output.kind === 'disposed' || (output.kind === 'direct' && this.preset === 'off')) return
    try {
      const context = new AudioContext()
      const ready = Promise.resolve().then(() => this.open(context, output.kind === 'direct'))
      this.output = { kind: 'opening', context, ready }
      return ready
    } catch {
      this.useDirectOutput()
    }
  }

  private useDirectOutput() {
    this.output = { kind: 'direct' }
    if (this.preset !== 'off') this.onAvailability?.(false)
  }

  private async open(context: AudioContext, retrying: boolean) {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      if (this.output.kind !== 'opening') return
      if (context.state !== 'running') {
        // A device which requires a gesture can leave resume pending indefinitely.
        await Promise.race([
          context.resume(),
          new Promise<void>((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Audio output is suspended')), 500)
          }),
        ])
      }
      if (this.output.kind !== 'opening') return
      const graph = connectEqualizer(context, this.element, this.level)
      graph.setPreset(this.preset, this.level)
      this.element.volume = 1
      this.element.muted = false
      this.output = { kind: 'connected', context, graph }
      if (retrying) this.onAvailability?.(true)
    } catch {
      if (this.output.kind !== 'opening') return
      void context.close().catch(() => {})
      this.useDirectOutput()
    } finally {
      clearTimeout(timeout)
    }
  }

  dispose() {
    const output = this.output
    this.output = { kind: 'disposed' }
    if ('context' in output && output.context.state !== 'closed') void output.context.close().catch(() => {})
  }
}
