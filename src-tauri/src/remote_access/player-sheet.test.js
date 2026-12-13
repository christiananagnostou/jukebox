// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPlayerSheet } from './player-sheet.js'

let panel, handle, sheet
beforeEach(() => {
  document.body.innerHTML = '<dialog><div id="handle"></div></dialog>'
  panel = document.querySelector('dialog')
  handle = document.querySelector('#handle')
  panel.scrollTo = vi.fn()
  sheet = createPlayerSheet(panel, handle)
})
describe('Now Playing sheet', () => {
  it('retains dialog semantics and Escape dismissal with reduced motion', async () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true })
    panel.animate = vi.fn()
    await sheet.open()
    expect(panel.open).toBe(true)
    expect(panel.animate).not.toHaveBeenCalled()
    expect(panel.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'instant' })
    panel.dispatchEvent(new Event('cancel', { cancelable: true }))
    await Promise.resolve()
    expect(panel.open).toBe(false)
    vi.restoreAllMocks()
  })
  it('keeps the sheet open when a reopen supersedes an unfinished close', async () => {
    const transitions = []
    panel.animate = vi.fn(() => {
      let resolve
      const finished = new Promise((r) => {
        resolve = r
      })
      const animation = { finished, cancel: () => resolve() }
      transitions.push({ resolve, animation })
      return animation
    })
    const first = sheet.open()
    transitions[0].resolve()
    await first
    const closing = sheet.close()
    const reopening = sheet.open()
    transitions.at(-1).resolve()
    await Promise.all([closing, reopening])
    expect(panel.open).toBe(true)
    const last = sheet.close()
    transitions.at(-1).resolve()
    await last
    expect(panel.open).toBe(false)
  })

  it('keeps Escape in control when a captured drag ends during dismissal', async () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true })
    try {
      Object.defineProperty(panel, 'clientHeight', { value: 640 })
      handle.setPointerCapture = vi.fn()
      handle.hasPointerCapture = () => true
      handle.releasePointerCapture = vi.fn()
      await sheet.open()
      const pointer = (type, y) => handle.dispatchEvent(new PointerEvent(type, { pointerId: 3, clientY: y, button: 0 }))
      pointer('pointerdown', 10)
      pointer('pointermove', 20)
      panel.dispatchEvent(new Event('cancel', { cancelable: true }))
      pointer('pointerup', 20)
      await Promise.resolve()
      expect(panel.open).toBe(false)
      expect(handle.releasePointerCapture).toHaveBeenCalledWith(3)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('releases dialog and gesture listeners when the player is disposed', async () => {
    await sheet.open()
    sheet.dispose()
    panel.showModal()
    const cancel = new Event('cancel', { cancelable: true })
    panel.dispatchEvent(cancel)
    expect(cancel.defaultPrevented).toBe(false)
    handle.setPointerCapture = vi.fn()
    handle.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 4, button: 0 }))
    expect(handle.setPointerCapture).not.toHaveBeenCalled()
  })
})
