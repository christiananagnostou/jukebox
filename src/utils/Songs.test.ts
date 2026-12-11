import { describe, expect, it } from 'vitest'

import { upcomingContextIndices } from './Songs'

function preview(order: number[], cursor: number | null, repeatMode: 'off' | 'one' | 'all' = 'off') {
  return upcomingContextIndices({ context: { order, cursor, trackIds: order.map(() => 'repeated') }, repeatMode })
}

describe('upcoming playback order', () => {
  it('wraps once without repeating the current song', () => {
    expect(preview([0, 1, 2], 2, 'all')).toEqual([0, 1])
    expect(preview([0, 1, 2], 2)).toEqual([])
  })

  it('handles empty, single-song, and stale indices', () => {
    expect(preview([], null)).toEqual([])
    expect(preview([0], 0, 'all')).toEqual([])
    expect(preview([0, 1], 5)).toEqual([])
  })

  it('starts at the beginning when playback has no current context selection', () => {
    expect(preview([2, 1, 0], null)).toEqual([2, 1, 0])
  })

  it('preserves the exact context index when track IDs repeat', () => {
    expect(preview([2, 0, 1], 1, 'all')).toEqual([1, 2])
  })

  it('matches the native next command at every cursor in sequential and shuffled playback', () => {
    for (let length = 1; length <= 36; length++) {
      const positions = Array.from({ length }, (_, index) => index)
      const shuffled = [...positions.filter((i) => i % 2 === 1), ...positions.filter((i) => i % 2 === 0)]
      for (const order of [positions, shuffled])
        for (const cursor of positions) {
          for (const mode of ['off', 'all', 'one'] as const) {
            const expected = []
            for (let step = 1; step < length && step <= 10; step++) {
              if (cursor + step >= length && mode !== 'all') break
              expected.push(order[(cursor + step) % length])
            }
            expect(preview(order, cursor, mode)).toEqual(expected)
          }
        }
    }
  })
})
