import { describe, it, expect } from 'vitest'

import { activity, calendarDay, dayKey, listeningRange, listeningTime, shiftPeriod, timeChange } from './listening'

describe('listening history calendar', () => {
  it.each([
    ['Week', 20270101, 20261228, 20270103, 20261221, 20261225],
    ['Week', 20260308, 20260302, 20260308, 20260223, 20260301],
    ['Month', 20240330, 20240301, 20240331, 20240201, 20240229],
    ['Month', 20261207, 20261201, 20261231, 20261101, 20261107],
    ['Year', 20240229, 20240101, 20241231, 20230101, 20230228],
  ] as const)(
    'compares like-for-like on a partial %s through %d',
    (period, today, start, last, previousStart, previousEnd) => {
      const range = listeningRange(period, today, today)
      expect(range.last).toBe(last)
      expect(range.query).toEqual({ kind: 'overview', start, end: today, previousStart, previousEnd })
    }
  )

  it('includes complete earlier months and never skips February from the 31st', () => {
    expect(shiftPeriod('Month', 20240331, -1)).toBe(20240201)
    expect(listeningRange('Month', 20240229, 20261207).query).toMatchObject({ end: 20240229, previousEnd: 20240131 })
  })

  it('round trips every local calendar day including daylight saving changes', () => {
    for (let i = 0; i < 366; i++) {
      const date = calendarDay(20240101, i)
      const key = dayKey(date)
      expect(calendarDay(key)).toEqual(date)
      expect(dayKey(calendarDay(key, 1))).toBe(dayKey(calendarDay(20240101, i + 1)))
    }
  })
  it('preserves source totals, blank days and a streak across a month boundary', () => {
    const days = [20240228, 20240229, 20240301, 20240303].map((date, i) => ({
      date,
      plays: 2,
      through: i + 1,
      localMs: 10000,
      jellyfinMs: i * 60000,
    }))
    const week = activity(listeningRange('Week', 20240228, 20240303), days)
    expect(week.bars.map((b) => b.plays)).toEqual([0, 0, 2, 2, 2, 0, 2])
    const year = activity(listeningRange('Year', 20240228, 20240303), days)
    expect(year.bars).toHaveLength(12)
    expect(year.bars[1]).toMatchObject({ date: 20240201, ms: 80000, plays: 4 })
    expect(year.peak.date).toBe(20240301)
    for (const stats of [year, week]) {
      expect(stats).toMatchObject({ local: 40000, remote: 360000, total: 400000, streak: 3 })
      expect(stats.tick * 3).toBeGreaterThanOrEqual(stats.peak.ms)
    }
    expect(days[0].localMs).toBe(10000)
  })
  it('keeps empty periods empty and avoids fictitious trends', () => {
    const stats = activity(listeningRange('Month', 20240201, 20240303), [])
    expect(stats.bars).toHaveLength(29)
    expect(stats.total).toBe(0)
    expect(stats.streak).toBe(0)
    expect(timeChange(10000, 0)).toBe('')
    expect(timeChange(150000, 100000)).toBe('+50%')
    expect(timeChange(60000, 100000)).toBe('-40%')
    expect(listeningTime(10000)).toBe('<1 min')
    expect(listeningTime(3660000)).toBe('1 hr 1 min')
  })
})
