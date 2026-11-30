/** @vitest-environment happy-dom */
import { describe, expect, it } from 'vitest'

import { keyboardTargetOwnsKey, shouldFocusLibrarySearch, type SearchShortcutEvent } from './search-shortcut'

const slash = (overrides: Partial<SearchShortcutEvent> = {}): SearchShortcutEvent => ({
  altKey: false,
  ctrlKey: false,
  key: '/',
  metaKey: false,
  target: null,
  ...overrides,
})

describe('library search shortcut', () => {
  it('focuses search for an unmodified slash outside an editor', () => {
    expect(shouldFocusLibrarySearch(slash())).toBe(true)
  })

  it('does not steal slash while typing or using a modified shortcut', () => {
    for (const tag of ['input', 'textarea', 'select']) {
      const target = document.createElement(tag)
      expect(shouldFocusLibrarySearch(slash({ target }))).toBe(false)
      for (const key of ['Enter', 'j', 'k', 'p', 'q']) expect(keyboardTargetOwnsKey({ key, target })).toBe(true)
    }
    for (const modifier of ['metaKey', 'ctrlKey', 'altKey'] as const) {
      expect(shouldFocusLibrarySearch(slash({ [modifier]: true }))).toBe(false)
    }
    expect(shouldFocusLibrarySearch(slash({ key: 's' }))).toBe(false)
  })

  it('reserves Enter for any focused control, including descendants of the control', () => {
    for (const control of ['button', 'a', 'summary']) {
      const parent = document.createElement(control)
      if (control === 'a') parent.setAttribute('href', '#album')
      const target = parent.appendChild(document.createElement('span'))
      expect(keyboardTargetOwnsKey({ key: 'Enter', target })).toBe(true)
      expect(keyboardTargetOwnsKey({ key: 'j', target })).toBe(false)
    }
    expect(keyboardTargetOwnsKey({ key: 'Enter', target: document.body })).toBe(false)
  })
})
