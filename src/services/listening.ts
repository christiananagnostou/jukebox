import type { ListeningOverview, ListenQuery } from './catalog-groups'

export const periods = ['Week', 'Month', 'Year'] as const
export type Period = (typeof periods)[number]

export function dayKey(date: Date) {
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate()
}

// Calendar arithmetic at local noon also works on 23- and 25-hour days.
export function calendarDay(key: number, offset = 0) {
  return new Date(Math.floor(key / 10000), (Math.floor(key / 100) % 100) - 1, (key % 100) + offset, 12)
}

export function formatDay(
  key: number,
  options: Intl.DateTimeFormatOptions = { month: 'long', day: 'numeric', year: 'numeric' }
) {
  return calendarDay(key).toLocaleDateString(undefined, options)
}

export function shiftPeriod(period: Period, anchor: number, step: number) {
  const date = calendarDay(anchor)
  if (period === 'Week') date.setDate(date.getDate() - ((date.getDay() + 6) % 7) + step * 7)
  else if (period === 'Month') date.setMonth(date.getMonth() + step, 1)
  else date.setFullYear(date.getFullYear() + step, 0, 1)
  return dayKey(date)
}

export function listeningRange(period: Period, anchor: number, today: number) {
  const start = shiftPeriod(period, anchor, 0)
  const last = dayKey(calendarDay(shiftPeriod(period, start, 1), -1))
  const end = Math.min(today, last)
  const previousStart = shiftPeriod(period, start, -1)
  let previousEnd = dayKey(calendarDay(start, -1))
  if (end < last) {
    const date = calendarDay(end)
    if (period === 'Week') previousEnd = dayKey(calendarDay(end, -7))
    else {
      const previous = calendarDay(previousStart)
      if (period === 'Year') previous.setMonth(date.getMonth())
      const days = new Date(previous.getFullYear(), previous.getMonth() + 1, 0).getDate()
      previous.setDate(Math.min(date.getDate(), days))
      previousEnd = dayKey(previous)
    }
  }
  const query = { kind: 'overview', start, end, previousStart, previousEnd } satisfies ListenQuery
  const label =
    period === 'Week'
      ? formatDay(start, {
          month: 'short',
          day: 'numeric',
          year: Math.floor(start / 10000) !== Math.floor(last / 10000) ? 'numeric' : undefined,
        }) +
        ' – ' +
        formatDay(last, { month: 'short', day: 'numeric', year: 'numeric' })
      : formatDay(start, { month: period === 'Month' ? 'long' : undefined, year: 'numeric' })
  return { period, label, start, end, last, query }
}

export function listeningTime(ms: number) {
  if (!ms) return '0 min'
  if (ms < 60000) return '<1 min'
  const mins = Math.round(ms / 60000)
  const hours = Math.floor(mins / 60)
  return hours ? hours + ' hr' + (mins % 60 ? ' ' + (mins % 60) + ' min' : '') : mins + ' min'
}

export function timeChange(ms: number, previous: number) {
  if (!previous) return ''
  const percent = Math.round((100 * (ms - previous)) / previous)
  return percent ? (percent > 0 ? '+' : '') + percent + '%' : 'Even'
}

type Range = ReturnType<typeof listeningRange>
type ChartDay = { date: number; localMs: number; remoteMs: number; plays: number }

function chartDate(period: Period, date: number) {
  return period === 'Year' ? Math.floor(date / 100) * 100 + 1 : date
}

// The shared chart and iPhone count exactly the same Jellyfin counters. Local
// files belong to the desktop view, where replay and rankings also include them.
export function listeningSummary(range: Range, today: number, overview?: ListeningOverview, selectedId?: string) {
  const firstSharedDay = dayKey(calendarDay(today, -364))
  const shared = range.end < firstSharedDay ? [] : (overview?.devices ?? [])
  const selected = shared.find((d) => d.deviceId === selectedId)
  const desktop = overview?.days ?? []
  const includeFiles = selected?.kind === 'desktop'
  const days = new Map<number, ChartDay>()
  let previous = 0
  const devices = shared.map(({ deviceId, kind, name, days: counters }) => {
    const included = !selected || selected.deviceId === deviceId
    const buckets: Record<number, number> = {}
    let total = 0
    const add = (date: number, ms: number) => {
      if (!ms || date < range.start || date > range.end) return
      const key = chartDate(range.period, date)
      buckets[key] = (buckets[key] ?? 0) + ms
      total += ms
      if (!included) return
      const day = days.get(date) ?? { date, localMs: 0, remoteMs: 0, plays: 0 }
      if (kind === 'desktop') day.localMs += ms
      else day.remoteMs += ms
      days.set(date, day)
    }
    for (const counter of counters) {
      const date = Number(counter.date.replaceAll('-', ''))
      add(date, counter.listenedMs)
      if (included && date >= range.query.previousStart && date <= range.query.previousEnd)
        previous += counter.listenedMs
    }
    if (kind === 'desktop' && includeFiles) {
      for (const day of desktop) add(day.date, day.localMs + (day.date < firstSharedDay ? day.jellyfinMs : 0))
    }
    const duplicate = shared.some((d) => d.name === name && d.deviceId !== deviceId)
    return { deviceId, kind, name: duplicate ? name + ' · ' + deviceId.slice(-4) : name, total, buckets }
  })
  const entries = shared.length
    ? [...days.values()].sort((a, b) => a.date - b.date)
    : desktop.map(({ date, localMs, jellyfinMs, plays }) => ({ date, localMs, remoteMs: jellyfinMs, plays }))
  const stats = activity(range, entries)
  if (!shared.length || includeFiles) previous = overview?.previousMs ?? 0
  else if (range.query.previousStart < firstSharedDay) previous = 0
  return {
    ...stats,
    count: entries.length,
    devices,
    selectedId: selected?.deviceId,
    phoneOnly: selected?.kind === 'phone',
    includeFiles,
    comparison: timeChange(stats.total, previous),
    localFiles: desktop.reduce((sum, day) => sum + day.localMs, 0),
  }
}

export function activity(range: Range, days: ChartDay[]) {
  const { period, start, last } = range
  const buckets = new Map<number, ChartDay>()
  let streak = 0,
    run = 0,
    previous = 0
  for (const day of days) {
    const key = chartDate(period, day.date)
    const bucket = buckets.get(key)
    if (bucket) {
      bucket.localMs += day.localMs
      bucket.remoteMs += day.remoteMs
      bucket.plays += day.plays
    } else buckets.set(key, { ...day, date: key })
    run = previous && dayKey(calendarDay(previous, 1)) === day.date ? run + 1 : 1
    previous = day.date
    streak = Math.max(streak, run)
  }
  const count = period === 'Year' ? 12 : period === 'Week' ? 7 : last % 100
  const bars = Array.from({ length: count }, (_, i) => {
    const date = period === 'Year' ? start + i * 100 : dayKey(calendarDay(start, i))
    const day = buckets.get(date)
    const localMs = day?.localMs ?? 0
    const remoteMs = day?.remoteMs ?? 0
    const label =
      period === 'Year'
        ? formatDay(date, { month: 'short' })
        : period === 'Week'
          ? formatDay(date, { weekday: 'short' })
          : String(i + 1)
    const title = period === 'Year' ? formatDay(date, { month: 'long', year: 'numeric' }) : formatDay(date)
    return { date, label, title, localMs, remoteMs, ms: localMs + remoteMs, plays: day?.plays ?? 0 }
  })
  const peak = bars.reduce((a, b) => (a.ms >= b.ms ? a : b))
  const local = bars.reduce((sum, b) => sum + b.localMs, 0)
  const remote = bars.reduce((sum, b) => sum + b.remoteMs, 0)
  const stepMinutes = [
    1, 2, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1440, 2880, 4320, 7200, 14400, 28800,
  ]
  const tick = (stepMinutes.find((m) => m * 60000 * 3 >= peak.ms) ?? Math.ceil(peak.ms / 180000)) * 60000
  return { bars, local, remote, total: local + remote, peak, streak, tick }
}
