import { expect, it, vi } from 'vitest'

import { BrowserAudioTransport } from './audio-transport'

it('ignores timeline events from the outgoing resource until the replacement has metadata', () => {
  const element = Object.assign(new EventTarget(), {
    dataset: {},
    load() {},
    src: '',
    currentSrc: 'old',
    currentTime: 94,
    readyState: 4,
    ended: true,
  })
  const transport = new BrowserAudioTransport(element as unknown as HTMLAudioElement)
  const observe = vi.fn()
  for (const event of ['timeupdate', 'durationchange', 'ended'] as const) transport.subscribe(event, observe)
  const emit = () => {
    for (const type of ['timeupdate', 'durationchange', 'ended']) element.dispatchEvent(new Event(type))
  }
  transport.load('next', 'song-b', { origin: 10, duration: 120 })
  emit()
  element.currentSrc = 'next'
  element.readyState = 0
  emit()
  expect(observe).not.toHaveBeenCalled()
  transport.currentTime = 10
  element.readyState = 1
  element.ended = false
  emit()
  expect(observe).toHaveBeenCalledTimes(2)
  expect(transport.currentTime).toBe(10)
})
