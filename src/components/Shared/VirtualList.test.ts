import { describe, expect, it } from 'vitest'

import { computeVirtualRange, scrollTopForVirtualRow } from './virtual-range'

describe('computeVirtualRange', () => {
  it('bounds rendered rows independently of library size', () => {
    for (const count of [10_000, 100_000, 1_000_000]) {
      const range = computeVirtualRange(150_000, 900, 30, count, 10)
      expect(range.endIndex - range.startIndex + 1).toBe(51)
    }
  })
  it('requests only the visible window and overscan', () => {
    expect(computeVirtualRange(300, 300, 30, 10_000, 10)).toEqual({
      startIndex: 0,
      endIndex: 30,
    })
    expect(computeVirtualRange(3_000, 300, 30, 10_000, 10)).toEqual({
      startIndex: 90,
      endIndex: 120,
    })
  })

  it('clamps the range at the end of the catalog', () => {
    expect(computeVirtualRange(2_850, 300, 30, 100, 10)).toEqual({
      startIndex: 85,
      endIndex: 99,
    })
  })
})

describe('scrollTopForVirtualRow', () => {
  it('fully reveals a selected row whenever it fits in the viewport', () => {
    const count = 20
    for (const height of [1, 24, 30, 34]) {
      for (const viewport of [height / 2, height, height * 2 - 0.5, height * 3, height * 3 + 0.5]) {
        for (const top of [0, 0.5, height, height + 0.5, height * 7]) {
          for (let row = 0; row < count; row += 1) {
            const change = scrollTopForVirtualRow(top, viewport, height, row, count)
            const nextTop = change ?? top
            const rowTop = row * height
            if (height > viewport) {
              expect(nextTop).toBe(rowTop)
            } else {
              expect(nextTop).toBeLessThanOrEqual(rowTop)
              expect(nextTop + viewport).toBeGreaterThanOrEqual(rowTop + height)
              if (rowTop >= top && rowTop + height <= top + viewport) expect(change).toBeUndefined()
            }
          }
        }
      }
    }
  })

  it('scrolls every newly selected row into view at an exact viewport boundary', () => {
    expect(scrollTopForVirtualRow(0, 90, 30, 2, 100)).toBeUndefined()
    expect(scrollTopForVirtualRow(0, 90, 30, 3, 100)).toBe(30)
    expect(scrollTopForVirtualRow(30, 90, 30, 4, 100)).toBe(60)
  })

  it('scrolls upward and rejects invalid geometry', () => {
    expect(scrollTopForVirtualRow(300, 90, 30, 8, 100)).toBe(240)
    expect(scrollTopForVirtualRow(0, 0, 30, 1, 100)).toBeUndefined()
    expect(scrollTopForVirtualRow(0, 90, 30, 100, 100)).toBeUndefined()
  })
})
