import { expect, test } from 'vitest'

import { startupPages, startupPath } from './desktop-preferences'

test('only top-level listening and library destinations can be launch targets', () => {
  expect(startupPages.map((page) => page.href)).toEqual([
    '/',
    '/songs/',
    '/albums/',
    '/artists/',
    '/playlists/',
    '/storage/',
  ])
  for (const { href } of startupPages) expect(startupPath(href!)).toBe(href)
  for (const value of [
    null,
    '',
    '/remote/',
    '/settings/',
    '/albums/?search=x',
    'https://example.test/',
    '//example.test/',
  ])
    expect(startupPath(value)).toBe('/')
})
