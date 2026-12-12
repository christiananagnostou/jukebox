// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { bindNavigationHistory } from './navigation-history'

const back = vi.fn()
const forward = vi.fn()
let dispose: () => void

beforeEach(() => {
  vi.clearAllMocks()
  for (const [direction, click] of Object.entries({ back, forward })) {
    const button = document.createElement('button')
    button.dataset.historyDirection = direction
    button.addEventListener('click', click)
    document.body.append(button)
  }
  dispose = bindNavigationHistory(window, () => {})
})

afterEach(() => {
  dispose()
  document.body.replaceChildren()
})

it('takes over only cancelable side-button releases and unbinds with the toolbar', () => {
  const mouse = (button: number, type = 'mouseup') => new MouseEvent(type, { button, cancelable: true })
  for (const button of [0, 1, 2, 5]) expect(window.dispatchEvent(mouse(button))).toBe(true)
  for (const type of ['mousedown', 'auxclick']) expect(window.dispatchEvent(mouse(3, type))).toBe(true)
  const claimed = mouse(3)
  claimed.preventDefault()
  window.dispatchEvent(claimed)
  window.dispatchEvent(new MouseEvent('mouseup', { button: 4, cancelable: false }))
  expect(back).not.toHaveBeenCalled()
  expect(forward).not.toHaveBeenCalled()
  expect(window.dispatchEvent(mouse(3))).toBe(false)
  expect(window.dispatchEvent(mouse(4))).toBe(false)
  dispose()
  expect(window.dispatchEvent(mouse(3))).toBe(true)
  expect(back).toHaveBeenCalledTimes(1)
  expect(forward).toHaveBeenCalledTimes(1)
})

it('accepts browser keys and common mouse remappings while preserving word movement in editors', () => {
  const key = (key: string, options: KeyboardEventInit = {}) =>
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  const input = document.body.appendChild(document.createElement('input'))
  expect(input.dispatchEvent(key('ArrowLeft', { altKey: true }))).toBe(true)
  expect(window.dispatchEvent(key('ArrowRight'))).toBe(true)
  expect(window.dispatchEvent(key('[', { metaKey: true, shiftKey: true }))).toBe(true)
  for (const event of [
    key('BrowserBack'),
    key('BrowserForward'),
    key('[', { metaKey: true }),
    key(']', { metaKey: true }),
    key('ArrowLeft', { altKey: true }),
    key('ArrowRight', { altKey: true }),
  ]) {
    expect(window.dispatchEvent(event)).toBe(false)
  }
  expect(back).toHaveBeenCalledTimes(3)
  expect(forward).toHaveBeenCalledTimes(3)
})
