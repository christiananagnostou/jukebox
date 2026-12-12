import { expect, test as base, type Page } from '@playwright/test'
import { desktopAudioState, mockDesktop, recordedCalls, serveEqualizerTone } from './fixtures'

const test = base.extend<{ toneUrl: string }>({
  toneUrl: async ({ baseURL }, use) => {
    const media = await serveEqualizerTone(new URL(baseURL!).origin)
    try {
      await use(media.url)
    } finally {
      media.close()
    }
  },
})

type MeterWindow = Window & {
  eqMeter?: AnalyserNode
  eqFilters: BiquadFilterNode[]
  eqOutput?: GainNode
  fixtureAudio?: HTMLAudioElement
  eqBreaks?: string[]
}

function levels(page: Page, samples: boolean) {
  return page.evaluate((samples) => {
    const w = window as MeterWindow
    const meter = w.eqMeter
    if (!meter) return null
    // MiniBrowser can return silence even for a known-good same-origin WAV.
    // Its live filter response still measures the real graph, including its output gain.
    if (!samples) {
      const frequencies = new Float32Array([62.5, 2000])
      const magnitude = new Float32Array(2)
      const phase = new Float32Array(2)
      const response = [w.eqOutput!.gain.value, w.eqOutput!.gain.value]
      for (const filter of w.eqFilters) {
        filter.getFrequencyResponse(frequencies, magnitude, phase)
        for (const i of [0, 1]) response[i] *= magnitude[i]
      }
      return { bass: 20 * Math.log10(response[0]), voice: 20 * Math.log10(response[1]) }
    }
    const spectrum = new Float32Array(meter.frequencyBinCount)
    meter.getFloatFrequencyData(spectrum)
    const db = (hz: number) => {
      const bin = Math.round((hz * meter.fftSize) / meter.context.sampleRate)
      return Math.max(...spectrum.slice(bin - 1, bin + 2))
    }
    return { bass: db(62.5), voice: db(2000) }
  }, samples)
}

test('changes EQ on local and converted Jellyfin audio without interrupting playback or the queue', async ({
  page,
  toneUrl,
  browserName,
}) => {
  await mockDesktop(page, { exposeSources: true, pausedJellyfin: true, transcodedJellyfin: true, mediaUrl: toneUrl })
  const samples = browserName === 'chromium'
  const signal = () => levels(page, samples)
  // Measure the actual samples entering the device and attenuate the test tone after measurement.
  await page.addInitScript(() => {
    const w = window as MeterWindow
    w.eqFilters = []
    const connect = AudioNode.prototype.connect
    AudioNode.prototype.connect = new Proxy(connect, {
      apply(original, node, args) {
        if (node instanceof BiquadFilterNode) w.eqFilters.push(node)
        if (!(args[0] instanceof AudioDestinationNode)) return Reflect.apply(original, node, args)
        const context: AudioContext = node.context
        const meter = context.createAnalyser()
        meter.fftSize = 4096
        meter.smoothingTimeConstant = 0
        const sink = context.createGain()
        sink.gain.value = 0.0001
        Reflect.apply(original, node, [meter])
        Reflect.apply(original, meter, [sink])
        Reflect.apply(original, sink, args)
        w.eqMeter = meter
        w.eqOutput = node
        return args[0]
      },
    })
  })
  await page.goto('/songs/')
  const picker = page.getByRole('combobox', { name: 'Equalizer preset' })
  const slider = page.getByRole('slider', { name: 'Playback position' })
  await expect(picker).toHaveValue('off')
  for (const remote of [false, true]) {
    await page
      .getByRole('button', {
        name: remote ? 'Play Track 1 by Fixture artist' : 'Play Local Song 1 by Local Artist 1',
        exact: true,
      })
      .click()
    await expect(page.getByRole('region', { name: 'Now playing', exact: true })
      .getByRole('heading', { name: remote ? 'Track 1' : 'Local Song 1', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
    await expect(slider).toHaveAttribute('max', '30')
    // Seek on a playback tick so a pending repaint competes with the user's input.
    await slider.evaluate((element) => {
      const audio = (window as MeterWindow).fixtureAudio!
      const input = element as HTMLInputElement
      audio.addEventListener('timeupdate', () => {
        input.valueAsNumber = 10
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new Event('change', { bubbles: true }))
      }, { once: true })
    })
    if (remote) await expect.poll(async () => (await desktopAudioState(page))?.src).toContain('startMs=10000')
    else await expect.poll(async () => (await desktopAudioState(page))?.time ?? 0).toBeGreaterThan(9.9)
    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(9.9)
    await picker.selectOption('off')
    await expect.poll(async () => (await signal())?.voice ?? -Infinity).toBeGreaterThan(samples ? -33.5 : -0.25)
    const flat = (await signal())!
    const playing = (await desktopAudioState(page))!
    const transportCalls = async () =>
      (await recordedCalls(page)).filter(
        (c) => c.command === 'authorize_playback_asset' || c.command === 'dispatch_playback_command'
      )
    const before = (await transportCalls()).length
    await page.evaluate(() => {
      const w = window as MeterWindow
      w.eqBreaks = []
      for (const event of ['loadstart', 'seeking', 'pause', 'waiting', 'ended']) {
        w.fixtureAudio!.addEventListener(event, () => w.eqBreaks!.push(event), { once: true })
      }
    })
    await picker.selectOption('bass-boost')
    await expect.poll(async () => (await signal())!.voice - flat.voice).toBeLessThan(-4)
    const bassBoost = (await signal())!
    expect(bassBoost.bass - flat.bass).toBeGreaterThan(-1.5)
    await picker.selectOption('warm')
    await picker.selectOption('bright')
    await picker.selectOption('vocal-clarity')
    await expect.poll(async () => (await signal())!.bass - flat.bass).toBeLessThan(-4)
    await expect.poll(async () => Math.abs((await signal())!.voice - flat.voice)).toBeLessThan(1)
    const after = (await desktopAudioState(page))!
    expect(after.src).toBe(playing.src)
    await expect.poll(async () => (await desktopAudioState(page))!.time).toBeGreaterThan(playing.time)
    expect(after.paused).toBe(false)
    expect(await page.evaluate(() => (window as MeterWindow).eqBreaks)).toEqual([])
    expect((await transportCalls()).length).toBe(before)
    await page.getByRole('button', { name: 'Mute', exact: true }).click()
    await expect.poll(async () => (await signal())!.voice).toBeLessThan(-85)
    await page.getByRole('button', { name: 'Unmute', exact: true }).click()
    await expect.poll(async () => Math.abs((await signal())!.voice - flat.voice)).toBeLessThan(1)
    await picker.selectOption('off')
    await expect.poll(async () => Math.abs((await signal())!.bass - flat.bass)).toBeLessThan(1)
  }
  await picker.selectOption('warm')
  await page.reload()
  await expect(picker).toHaveValue('warm')
})
