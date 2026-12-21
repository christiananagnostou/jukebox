import { describe, it, expect } from 'vitest'

import {
  activity,
  shortTime,
  syncFreshness,
  calendarDay,
  dayKey,
  listeningRange,
  listeningSummary,
  listeningTime,
  shiftPeriod,
  timeChange,
} from './listening'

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
      remoteMs: i * 60000,
    }))
    const week = activity(listeningRange('Week', 20240228, 20240303), days)
    expect(week.bars.map((b) => b.plays)).toEqual([0, 0, 2, 2, 2, 0, 2])
    const year = activity(listeningRange('Year', 20240228, 20240303), days)
    expect(year.bars).toHaveLength(12)
    expect(year.bars[1]).toMatchObject({ date: 20240201, ms: 80000, plays: 4 })
    expect(year.peak.date).toBe(20240301)
    for (const stats of [year, week]) {
      expect(stats).toMatchObject({ local: 40000, remote: 360000, total: 400000, streak: 3 })
      expect(stats.tick * 2).toBeGreaterThanOrEqual(stats.peak.ms)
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

describe('listening by device', () => {
  const today = 20261218
  const range = listeningRange('Month', today, today)
  const overview = {
    leaders: [],
    hours: [],
    tracks: 1,
    artists: 1,
    previousMs: 540000,
    days: [{ date: 20261207, localMs: 240000, jellyfinMs: 125000, plays: 3, through: 4 }],
    devices: [
      {
        deviceId: 'mac',
        name: 'Mac',
        kind: 'desktop' as const,
        days: [
          { date: '2026-11-07', listenedMs: 100000 },
          { date: '2026-12-07', listenedMs: 125000 },
        ],
      },
      {
        deviceId: 'phone-aaa1',
        name: 'iPhone',
        kind: 'phone' as const,
        days: [
          { date: '2026-11-08', listenedMs: 5000 },
          { date: '2026-11-19', listenedMs: 80000 },
          { date: '2026-12-07', listenedMs: 85000 },
          { date: '2026-12-19', listenedMs: 150000 },
        ],
      },
    ],
  }

  it('matches the paired client and counts the local Jellyfin renderer exactly once', () => {
    const combined = listeningSummary(range, today, overview)
    expect(combined).toMatchObject({
      total: 210000,
      local: 125000,
      remote: 85000,
      count: 1,
      localFiles: 240000,
      comparison: '+100%',
    })
    expect(combined.devices.map((d) => d.total)).toEqual([125000, 85000])
    expect(combined.bars[6]).toMatchObject({ ms: 210000, localMs: 125000, remoteMs: 85000 })
    expect(listeningSummary(range, today, overview, 'mac')).toMatchObject({
      total: 125000,
      remote: 0,
      privateFiles: false,
    })
    expect(listeningSummary(range, today, overview, 'local')).toMatchObject({
      total: 240000,
      remote: 0,
      privateFiles: true,
    })
    expect(listeningSummary(range, today, overview, 'phone-aaa1')).toMatchObject({
      total: 85000,
      local: 0,
      phoneOnly: true,
    })
    expect(listeningSummary(range, today, overview, 'revoked')).toEqual(combined)
    expect(listeningSummary(range, today, { ...overview, devices: undefined }, 'phone-aaa1')).toMatchObject({
      total: 365000,
      devices: [],
    })
    expect(overview.days).toEqual([{ date: 20261207, localMs: 240000, jellyfinMs: 125000, plays: 3, through: 4 }])
  })

  it('distinguishes a declined pairing choice from a pending upload and a legacy permission', () => {
    const phone = { deviceId: 'phone-aaa1', enabled: false, shared: false, partial: false, syncedAt: null }
    const status = (changes: { managedByPhone?: boolean; enabled?: boolean; shared?: boolean; partial?: boolean }) =>
      listeningSummary(range, today, { ...overview, phones: [{ ...phone, ...changes }] }).rankingStatus
    expect(status({})).toBe('legacy')
    expect(status({ enabled: true })).toBe('legacy')
    expect(status({ managedByPhone: true })).toBe('private')
    expect(status({ managedByPhone: true, enabled: true })).toBe('pending')
    expect(status({ managedByPhone: true, enabled: true, shared: true })).toBe('shared')
    expect(status({ enabled: true, shared: true, partial: true })).toBe('partial')
  })

  it('reports sharing only for the selected devices in a mixed household', () => {
    const phone = {
      deviceId: 'phone-aaa1',
      enabled: false,
      managedByPhone: true,
      shared: false,
      partial: false,
      syncedAt: null,
    }
    const mixed = {
      ...overview,
      devices: [...overview.devices, { ...overview.devices[1], deviceId: 'phone-bbb2' }],
      phones: [phone, { ...phone, deviceId: 'phone-bbb2', managedByPhone: false, enabled: true, shared: true }],
    }
    expect(listeningSummary(range, today, mixed).rankingStatus).toBe('partial')
    for (const id of ['mac', 'local', 'phone-aaa1']) {
      expect(listeningSummary(range, today, mixed, id).rankingStatus).toBe('private')
    }
    expect(listeningSummary(range, today, mixed, 'phone-bbb2').rankingStatus).toBe('shared')
  })

  it('keeps chart scales stable, averages elapsed days and reports real records and freshness', () => {
    const stats = listeningSummary(range, today, overview)
    expect(stats.average).toBe(210000 / 18)
    expect(stats.record).toEqual({ date: 20261207, ms: 210000 })
    expect(stats.tick).toEqual(listeningSummary(range, today, overview, 'phone-aaa1').tick)
    expect(shortTime(71000)).toBe('1m 11s')
    expect(shortTime(3600000)).toBe('1h')
    expect(syncFreshness(undefined, 100000)).toBe('Sync time unknown')
    expect(syncFreshness(100000, 130000)).toBe('Synced now')
    expect(syncFreshness(100000, 220000)).toBe('Synced 2m ago')
    expect(syncFreshness(100000, 100000 + 86400000)).toBe('Synced 1d ago')
  })

  it('separates identically named phones, merges calendar days and omits incomplete comparisons', () => {
    const input = {
      ...overview,
      devices: [
        ...overview.devices,
        {
          deviceId: 'phone-aaa2',
          name: 'iPhone',
          kind: 'phone' as const,
          days: [
            { date: '2026-12-06', listenedMs: 1000 },
            { date: '2026-12-07', listenedMs: 5000 },
          ],
        },
      ],
    }
    const year = listeningSummary(listeningRange('Year', today, today), today, input)
    expect(year.devices.map((d) => d.name)).toEqual(['Mac', 'iPhone · aaa1', 'iPhone · aaa2'])
    expect(year.comparison).toBe('')
    expect(year.bars[11].ms).toBe(216000)
    expect(year.devices.map((d) => d.buckets[20261201])).toEqual([125000, 85000, 6000])
    expect(year.streak).toBe(2)
    expect(listeningSummary(range, today, input, 'phone-aaa2')).toMatchObject({ total: 6000, count: 2 })
    expect(listeningSummary(range, today, { ...input, days: [] }, 'phone-aaa1')).toMatchObject({ total: 85000 })
  })

  it('sums every device exactly once across all cutoffs, including leap years and time changes', () => {
    for (const date of [20240229, 20260308, 20261101, 20270101]) {
      const devices = overview.devices.map((d, i) => ({
        ...d,
        days: Array.from({ length: 365 }, (_, k) => {
          const key = String(dayKey(calendarDay(date, -k)))
          return { date: key.slice(0, 4) + '-' + key.slice(4, 6) + '-' + key.slice(6), listenedMs: (k + 1) * (i + 1) }
        }),
      }))
      for (const period of ['Week', 'Month', 'Year'] as const) {
        const span = listeningRange(period, date, date)
        const summary = listeningSummary(span, date, { ...overview, days: [], devices })
        const count = summary.count
        expect(summary.total).toBe((3 * count * (count + 1)) / 2)
        expect(summary.total).toBe(summary.devices.reduce((total, d) => total + d.total, 0))
        expect(summary.total).toBe(summary.bars.reduce((total, b) => total + b.ms, 0))
        expect(summary.streak).toBe(count)
      }
    }
  })
})
