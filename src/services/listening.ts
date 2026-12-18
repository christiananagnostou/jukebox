import type { ListeningDay, ListenQuery } from './catalog-groups'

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
  const query: ListenQuery = { kind: 'overview', start, end, previousStart, previousEnd }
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

export function activity(range: ReturnType<typeof listeningRange>, days: ListeningDay[]) {
  const { period, start, last } = range
  const buckets = new Map<number, ListeningDay>()
  let streak = 0,
    run = 0,
    previous = 0
  for (const day of days) {
    const key = period === 'Year' ? Math.floor(day.date / 100) * 100 + 1 : day.date
    const bucket = buckets.get(key)
    if (bucket) {
      bucket.localMs += day.localMs
      bucket.jellyfinMs += day.jellyfinMs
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
    const remoteMs = day?.jellyfinMs ?? 0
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
