import { expect, it } from 'vitest'

import { evictDistantPages, itemAt, pageRange } from './page-window'

it('keeps the five closest pages for sparse windows, preferring the earlier page on ties', () => {
  const keys = [19, 3, 0, 1, 10, 15, 18, 4, 6]
  for (let start = 0; start < 21; start++) {
    for (let end = start; end < 21; end++) {
      const pages = Object.fromEntries(keys.map((key) => [key, [key]]))
      const distance = (n: number) => Math.abs(n - (start + end) / 2)
      const ordered = [...keys].sort((a, b) => distance(a) - distance(b) || a - b)
      expect(evictDistantPages(pages, start, end).map(Number)).toEqual(ordered.slice(5))
      expect(Object.keys(pages).map(Number)).toEqual(ordered.slice(0, 5).sort((a, b) => a - b))
    }
  }
})

it('keeps range and item lookups aligned at page boundaries', () => {
  for (const size of [50, 100]) {
    const catalog = { pages: { 1: Array.from({ length: size }, (_, i) => i + size) } }
    expect(pageRange(-5, 0, size)).toEqual([0, 0])
    expect(pageRange(size, size - 1, size)).toEqual([1, 1])
    expect(pageRange(size - 1, size, size)).toEqual([0, 1])
    expect(itemAt(catalog, size - 1, size)).toBeUndefined()
    expect(itemAt(catalog, size, size)).toBe(size)
    expect(itemAt(catalog, 2 * size - 1, size)).toBe(2 * size - 1)
    expect(itemAt(catalog, 2 * size, size)).toBeUndefined()
    expect(evictDistantPages(catalog.pages, 20, 21)).toEqual([])
  }
})
