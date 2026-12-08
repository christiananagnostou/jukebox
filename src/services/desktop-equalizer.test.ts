import { afterEach, expect, it, vi } from 'vitest'

import { BrowserAudioTransport } from './audio-transport'
import { equalizerPreset } from './desktop-equalizer'

function graphFixture() {
  const param = () => ({ value: 0, setTargetAtTime: vi.fn() })
  const node = () => ({ connect: vi.fn((next) => next) })
  const filter = () => ({ ...node(), gain: param(), frequency: param(), Q: param(), type: '' })
  const output = { ...node(), gain: param() }
  const context = {
    state: 'running',
    currentTime: 10,
    createBiquadFilter: vi.fn(filter),
    createGain: () => output,
    createMediaElementSource: vi.fn(node),
    destination: node(),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
  const create = vi.fn(function () {
    return context
  })
  vi.stubGlobal('AudioContext', create)
  const element = {
    crossOrigin: null,
    dataset: {},
    paused: true,
    volume: 1,
    muted: false,
    load: vi.fn(),
    pause: vi.fn(),
    play: vi.fn(async () => {
      element.paused = false
    }),
  }
  const unavailable = vi.fn()
  const transport = new BrowserAudioTransport(element as unknown as HTMLAudioElement, unavailable)
  return { context, create, element, output, transport, unavailable }
}

afterEach(() => vi.unstubAllGlobals())

it('connects once before the first play and ramps the same graph across songs and seeks', async () => {
  const { context, create, element, output, transport } = graphFixture()
  expect(element.crossOrigin).toBe('anonymous')
  transport.load('local', 'one')
  expect(create).not.toHaveBeenCalled()
  await transport.play()
  expect(context.createMediaElementSource.mock.invocationCallOrder[0]).toBeLessThan(
    element.play.mock.invocationCallOrder[0]
  )
  transport.equalizer.setPreset('bass-boost')
  const filters = context.createBiquadFilter.mock.results.map(({ value }) => value!)
  expect(filters.map((f) => [f.type, f.frequency.value])).toEqual([
    ['lowshelf', 180],
    ['peaking', 2000],
    ['highshelf', 4500],
  ])
  const expectCurve = (gains: number[], headroom: number) => {
    filters.forEach((f, i) =>
      expect(f.gain.setTargetAtTime).toHaveBeenLastCalledWith(gains[i], context.currentTime, 0.015)
    )
    expect(output.gain.setTargetAtTime).toHaveBeenLastCalledWith(10 ** (-headroom / 20), context.currentTime, 0.015)
  }
  expectCurve([5, 0, 0], 5)
  transport.volume = 0.4
  expect(output.gain.setTargetAtTime).toHaveBeenLastCalledWith(0.4 * 10 ** (-5 / 20), 10, 0.015)
  transport.muted = true
  expect(output.gain.setTargetAtTime).toHaveBeenLastCalledWith(0, 10, 0.015)
  transport.volume = 1
  transport.muted = false
  transport.load('remote?startMs=4000', 'two', { origin: 4, duration: 30 })
  transport.currentTime = 9
  context.currentTime = 15
  transport.equalizer.setPreset('bright')
  transport.equalizer.setPreset('vocal-clarity')
  expectCurve([-2, 3, -1], 3)
  transport.equalizer.setPreset('off')
  expectCurve([0, 0, 0], 0)
  expect(transport.currentTime).toBe(9)
  expect(element.load).toHaveBeenCalledTimes(2)
  expect(element.play).toHaveBeenCalledTimes(1)
  expect(create).toHaveBeenCalledTimes(1)
  expect(context.createMediaElementSource).toHaveBeenCalledExactlyOnceWith(element)
  context.state = 'suspended'
  await transport.play()
  expect(context.resume).toHaveBeenCalledOnce()
})

it.each(['warm', 'off', 'pause', 'replace', 'dispose'] as const)(
  'honors %s during audio output activation',
  async (latest) => {
    const { context, element, transport } = graphFixture()
    context.state = 'suspended'
    let resume!: () => void
    context.resume.mockReturnValue(
      new Promise<void>((resolve) => {
        resume = resolve
      })
    )
    transport.equalizer.setPreset('bright')
    const starting = transport.play()
    await Promise.resolve()
    expect(context.resume).toHaveBeenCalledOnce()
    expect(element.play).not.toHaveBeenCalled()
    expect(context.createMediaElementSource).not.toHaveBeenCalled()
    if (latest === 'pause') transport.pause()
    else if (latest === 'dispose') {
      transport.pause()
      transport.equalizer.dispose()
    } else if (latest === 'replace') transport.load('second', 'two')
    else transport.equalizer.setPreset(latest)
    context.state = 'running'
    resume()
    await starting
    expect(context.createMediaElementSource).toHaveBeenCalledTimes(latest === 'dispose' ? 0 : 1)
    if (latest === 'warm' || latest === 'off') {
      expect(element.play).toHaveBeenCalledOnce()
      expect(context.createBiquadFilter.mock.results[0].value?.gain.setTargetAtTime).toHaveBeenLastCalledWith(
        latest === 'warm' ? 2 : 0,
        10,
        0.015
      )
    } else expect(element.play).not.toHaveBeenCalled()
    transport.equalizer.dispose()
    expect(context.close).toHaveBeenCalledOnce()
  }
)

it('keeps the original stream playable after an output failure and allows retrying', async () => {
  const { context, element, transport, unavailable } = graphFixture()
  context.state = 'suspended'
  context.resume.mockRejectedValueOnce(new Error('Audio output unavailable'))
  transport.equalizer.setPreset('bright')
  await transport.play()
  expect(unavailable).toHaveBeenCalledOnce()
  expect(element.play).toHaveBeenCalledOnce()
  expect(context.createMediaElementSource).not.toHaveBeenCalled()
  context.state = 'running'
  await transport.play()
  expect(context.createMediaElementSource).toHaveBeenCalledOnce()
  expect(unavailable.mock.calls).toEqual([[false], [true]])
  expect(element.load).not.toHaveBeenCalled()
})

it('bounds a blocked device activation and keeps the direct volume and mute settings', async () => {
  vi.useFakeTimers()
  try {
    const { context, element, transport } = graphFixture()
    context.state = 'suspended'
    let resume!: () => void
    context.resume.mockReturnValue(
      new Promise<void>((resolve) => {
        resume = resolve
      })
    )
    transport.volume = 0.35
    transport.muted = true
    const starting = transport.play()
    await vi.advanceTimersByTimeAsync(501)
    await starting
    resume()
    await Promise.resolve()
    expect(element).toMatchObject({ volume: 0.35, muted: true })
    expect(element.play).toHaveBeenCalledOnce()
    expect(context.createMediaElementSource).not.toHaveBeenCalled()
    await transport.play()
    expect(context.resume).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('only restores known preset identifiers', () => {
  expect(['bright', null, '', 'invalid', 'constructor', '__proto__'].map(equalizerPreset)).toEqual([
    'bright',
    'off',
    'off',
    'off',
    'off',
    'off',
  ])
})
