import { describe, expect, it } from 'vitest'

import { catalogLayout, catalogRanges, catalogSlot } from './combined-catalog'

describe('combined catalog coordinates', () => {
  it('matches round-robin enumeration and every visible window for uneven source counts', () => {
    const counts = Array.from({ length: 5 }, (_, i) => i)
    for (const a of counts) {
      for (const b of counts) {
        for (const c of counts) {
          const sources = [
            { id: 'a', total: a },
            { id: 'b', total: b },
            { id: 'c', total: c },
          ]
          const slots = counts.flatMap((offset) =>
            sources.filter(({ total }) => offset < total).map(({ id }) => ({ id, offset }))
          )
          const layout = catalogLayout(sources)
          expect(layout.total).toBe(a + b + c)
          expect(Array.from({ length: layout.total }, (_, index) => catalogSlot(layout, index))).toEqual(slots)
          expect(catalogSlot(layout, -1)).toBeUndefined()
          expect(catalogSlot(layout, layout.total)).toBeUndefined()

          for (let start = 0; start < slots.length; start++) {
            for (let end = start; end < slots.length; end++) {
              const expected = new Map<string, { start: number; end: number }>()
              for (const slot of slots.slice(start, end + 1)) {
                expected.set(slot.id, { start: expected.get(slot.id)?.start ?? slot.offset, end: slot.offset })
              }
              expect(catalogRanges(layout, start, end)).toEqual(expected)
            }
          }
        }
      }
    }
  })

  it('jumps into a large catalog without enumerating previous rows', () => {
    const layout = catalogLayout([
      { id: 'local', total: 300 },
      { id: 'remote', total: 100_000 },
    ])
    expect(layout.bands).toHaveLength(2)
    expect(catalogSlot(layout, 99_300)).toEqual({ id: 'remote', offset: 99_000 })
    expect(catalogRanges(layout, 99_300, 99_335)).toEqual(new Map([['remote', { start: 99_000, end: 99_035 }]]))
  })
})
