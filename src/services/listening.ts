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

export function durationParts(ms: number) {
  const seconds = Math.round(ms / 1000)
  if (ms > 0 && seconds < 600) {
    const minutes = Math.floor(seconds / 60)
    return [
      ...(minutes ? [{ value: minutes, unit: 'm' }] : []),
      ...(seconds % 60 || !minutes ? [{ value: Math.max(1, seconds % 60), unit: 's' }] : []),
    ]
  }
  const minutes = Math.round(ms / 60000)
  const hours = Math.floor(minutes / 60)
  return [
    ...(hours ? [{ value: hours, unit: 'h' }] : []),
    ...(minutes % 60 || !hours ? [{ value: minutes % 60, unit: 'm' }] : []),
  ]
}
export const shortTime = (ms: number) =>
  durationParts(ms)
    .map(({ value, unit }) => value + unit)
    .join(' ')

export function syncFreshness(stamp: number | undefined, now: number) {
  if (!stamp || stamp > now + 60000) return 'Sync time unknown'
  const minutes = Math.floor((now - stamp) / 60000)
  if (minutes < 1) return 'Synced now'
  if (minutes < 60) return 'Synced ' + minutes + 'm ago'
  if (minutes < 1440) return 'Synced ' + Math.floor(minutes / 60) + 'h ago'
  return 'Synced ' + Math.floor(minutes / 1440) + 'd ago'
}

function elapsed(range: Range, from: number) {
  if (range.period === 'Year') return Math.floor(range.end / 100) - Math.floor(from / 100) + 1
  return 1 + Math.round((calendarDay(range.end).getTime() - calendarDay(from).getTime()) / 86400000)
}

export type ListeningStats = ReturnType<typeof listeningSummary>
export type ListeningRange = Range

function rankingStatus(phones: NonNullable<ListeningOverview['phones']>) {
  if (phones.some((p) => p.shared)) return phones.some((p) => p.partial || !p.shared) ? 'partial' : 'shared'
  if (phones.some((p) => p.managedByPhone && p.enabled)) return 'pending'
  if (phones.some((p) => !p.managedByPhone)) return 'legacy'
  return 'private'
}

export function listeningSummary(range: Range, today: number, overview?: ListeningOverview, selectedId?: string) {
  const firstSharedDay = dayKey(calendarDay(today, -364))
  const shared = range.end < firstSharedDay ? [] : (overview?.devices ?? [])
  const selected = shared.find((d) => d.deviceId === selectedId)
  const privateFiles = shared.length > 0 && selectedId === 'local'
  const paired = shared.length > 0 && !privateFiles
  const scopeId = privateFiles ? 'local' : (selected?.deviceId ?? 'all')
  const phones = overview?.phones ?? []
  const days = new Map<number, ChartDay>()
  const history = new Map<number, number>()
  let previous = 0
  const add = (date: number, local: number, remote: number, plays = 0) => {
    const ms = local + remote
    if (!ms || date > today) return
    if (date >= firstSharedDay) history.set(date, (history.get(date) ?? 0) + ms)
    if (date >= range.query.previousStart && date <= range.query.previousEnd) previous += ms
    if (date < range.start || date > range.end) return
    const day = days.get(date) ?? { date, localMs: 0, remoteMs: 0, plays: 0 }
    day.localMs += local
    day.remoteMs += remote
    day.plays += plays
    days.set(date, day)
  }
  const devices = shared.map(({ deviceId, kind, name, days: counters }) => {
    const buckets: Record<number, number> = {}
    let total = 0
    for (const { date: key, listenedMs: ms } of counters) {
      const date = Number(key.replaceAll('-', ''))
      if (date < firstSharedDay || date > today || ms <= 0) continue
      if (paired && (!selected || selected.deviceId === deviceId))
        add(date, kind === 'desktop' ? ms : 0, kind === 'phone' ? ms : 0)
      if (date >= range.start && date <= range.end) {
        const day = chartDate(range.period, date)
        buckets[day] = (buckets[day] ?? 0) + ms
        total += ms
      }
    }
    const duplicate = shared.some((d) => d.name === name && d.deviceId !== deviceId)
    const sync = phones.find((p) => p.deviceId === deviceId)
    return { deviceId, kind, name: duplicate ? name + ' · ' + deviceId.slice(-4) : name, total, buckets, sync }
  })
  const desktop = overview?.days ?? []
  if (!paired) {
    for (const d of desktop) add(d.date, d.localMs, privateFiles ? 0 : d.jellyfinMs, d.plays)
    for (const d of overview?.recent ?? []) {
      const ms = d.localMs + (privateFiles ? 0 : d.jellyfinMs)
      if (ms && d.date >= firstSharedDay && d.date <= today) history.set(d.date, ms)
    }
    previous = (privateFiles ? overview?.previousLocalMs : overview?.previousMs) ?? 0
  } else if (range.query.previousStart < firstSharedDay) previous = 0
  const entries = [...days.values()].sort((a, b) => a.date - b.date)
  const stats = activity(range, entries)
  const sortedDays = entries
    .map((d) => ({ date: d.date, ms: d.localMs + d.remoteMs }))
    .sort((a, b) => b.ms - a.ms || a.date - b.date)
  const record = [...history.entries()].sort(([a, x], [b, y]) => y - x || a - b)[0]
  const combinedPeak = devices.length
    ? Math.max(...stats.bars.map((b) => devices.reduce((sum, d) => sum + (d.buckets[b.date] ?? 0), 0)))
    : 0
  const synced = phones.filter((p) => selected?.kind !== 'phone' || p.deviceId === selected.deviceId)
  const syncTime = synced.length ? Math.min(...synced.map((p) => p.syncedAt ?? 0)) : undefined
  return {
    ...stats,
    tick: chartTick(Math.max(stats.peak.ms, paired ? combinedPeak : 0)),
    count: entries.length,
    devices,
    scope: overview?.scopes?.[scopeId],
    selectedId: scopeId === 'all' ? undefined : scopeId,
    privateFiles,
    phoneOnly: selected?.kind === 'phone',
    comparison: timeChange(stats.total, previous),
    localFiles: desktop.reduce((sum, d) => sum + d.localMs, 0),
    average: stats.total / elapsed(range, paired ? Math.max(range.start, firstSharedDay) : range.start),
    peakDay: sortedDays[0],
    topDays: sortedDays.slice(0, 3),
    record: record ? { date: record[0], ms: record[1] } : undefined,
    syncTime,
    rankingStatus: paired && selected?.kind !== 'desktop' ? rankingStatus(synced) : 'private',
  }
}

function chartTick(peak: number) {
  const minutes = [1, 3, 5, 10, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1440, 2880, 4320, 7200, 14400, 28800]
  return (minutes.find((m) => m * 120000 >= peak) ?? Math.ceil(peak / 120000)) * 60000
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
  return { bars, local, remote, total: local + remote, peak, streak, tick: chartTick(peak.ms) }
}
