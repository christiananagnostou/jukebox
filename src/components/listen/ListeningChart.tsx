import { component$, useSignal, useVisibleTask$, type QRL } from '@builder.io/qwik'

import { MusicSourceIcon } from '~/components/library/MusicSourceIcon'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { RefreshIcon } from '~/components/svg/RefreshIcon'
import {
  durationParts,
  formatDay,
  listeningTime,
  shortTime,
  syncFreshness,
  type ListeningRange,
  type ListeningStats,
} from '~/services/listening'

type Props = {
  stats: ListeningStats
  range: ListeningRange
  selected?: number
  onDevice$: QRL<(id?: string) => void>
  onOpen$: QRL<(date?: number) => void>
}

const Freshness = component$<{ stamp?: number }>(({ stamp }) => {
  const now = useSignal(Date.now())
  useVisibleTask$(({ cleanup }) => {
    const timer = setInterval(() => (now.value = Date.now()), 30000)
    cleanup(() => clearInterval(timer))
  })
  return (
    <span
      class="listening-sync"
      title={stamp ? new Date(stamp).toLocaleString() : 'Waiting for a sync with your phone'}
    >
      <RefreshIcon />
      {syncFreshness(stamp, now.value)}
    </span>
  )
})

export const ListeningChart = component$<Props>((props) => {
  const hover = useSignal<number>()
  const plot = useSignal<HTMLElement>()
  // Capture a drag once. Sampling the frozen plot bounds never forces layout
  // while scrubbing, and releasing opens just the final day's track list.
  useVisibleTask$(({ track, cleanup }) => {
    const area = track(() => plot.value)
    if (!area) return
    const controller = new AbortController()
    const opts = { signal: controller.signal }
    let drag: { x: number; left: number; width: number; pointer: number; moved: boolean } | undefined
    let suppressClick = false
    area.addEventListener(
      'pointerdown',
      (e) => {
        if (!e.isPrimary || e.button !== 0) return
        const { left, width } = area.getBoundingClientRect()
        suppressClick = false
        drag = { x: e.clientX, left, width, pointer: e.pointerId, moved: false }
      },
      opts
    )
    area.addEventListener(
      'pointermove',
      (e) => {
        if (!drag || drag.pointer !== e.pointerId || !(e.buttons & 1)) return
        if (!drag.moved) {
          if (Math.abs(e.clientX - drag.x) < 4) return
          area.setPointerCapture(e.pointerId)
          drag.moved = true
        }
        const bars = props.stats.bars
        const i = Math.max(
          0,
          Math.min(bars.length - 1, Math.floor(((e.clientX - drag.left) * bars.length) / drag.width))
        )
        hover.value = bars[i].date <= props.range.end ? bars[i].date : undefined
      },
      opts
    )
    const end = (e: PointerEvent) => {
      if (!drag || drag.pointer !== e.pointerId) return
      suppressClick = drag.moved
      drag = undefined
      if (suppressClick) {
        const date = hover.value
        hover.value = undefined
        if (e.type === 'pointerup' && date && props.stats.bars.some((b) => b.date === date && b.ms))
          void props.onOpen$(date)
      }
    }
    window.addEventListener('pointerup', end, opts)
    window.addEventListener('pointercancel', end, opts)
    area.addEventListener(
      'click',
      (e) => {
        if (suppressClick && e.detail) {
          e.stopPropagation()
          e.preventDefault()
          suppressClick = false
        }
      },
      { ...opts, capture: true }
    )
    cleanup(() => controller.abort())
  })
  const { stats, range, selected } = props
  const year = range.period === 'Year'
  const focus = stats.bars.find((b) => b.date === (hover.value ?? selected))
  const shared = stats.devices.length > 0
  const device = stats.devices.find((d) => d.deviceId === stats.selectedId)
  const deviceTime = (d: ListeningStats['devices'][number]) =>
    focus && !stats.privateFiles ? (d.buckets[focus.date] ?? 0) : d.total
  const total = stats.devices.reduce((sum, d) => sum + deviceTime(d), 0)
  const unit = year ? 'month' : 'day'
  return (
    <section class="listening-chart" aria-label="Listening time">
      <div class="listening-caption">
        <div class="listening-summary">
          {shared && (
            <button
              type="button"
              class="listening-scope"
              aria-label="All devices"
              aria-pressed={!stats.selectedId}
              onClick$={() => props.onDevice$()}
            >
              {stats.privateFiles ? 'Local files' : 'Jellyfin · ' + (device?.name ?? 'All devices')}
            </button>
          )}
          <div class="listening-metric">
            <strong aria-label={listeningTime(stats.total)}>
              {durationParts(stats.total).map((part) => (
                <span key={part.unit}>
                  {part.value}
                  <small>{part.unit}</small>
                </span>
              ))}
            </strong>
            {shared && !stats.privateFiles && <Freshness stamp={stats.syncTime} />}
            {!shared && <span>listened</span>}
          </div>
        </div>
        {shared ? (
          <div class="listening-devices" role="group" aria-label="Listening devices">
            {stats.devices.map((d) => {
              const active = d.deviceId === device?.deviceId
              const ms = deviceTime(d)
              const pct = total ? Math.round((100 * ms) / total) : 0
              const name = d.kind === 'desktop' ? 'This ' + d.name : d.name
              return (
                <button
                  key={d.deviceId}
                  type="button"
                  data-kind={d.kind === 'desktop' ? 'local' : 'remote'}
                  aria-pressed={active}
                  title={
                    name +
                    ' · ' +
                    listeningTime(ms) +
                    (d.sync?.syncedAt ? ' · ' + new Date(d.sync.syncedAt).toLocaleString() : '')
                  }
                  onClick$={() => props.onDevice$(active ? undefined : d.deviceId)}
                >
                  <span>
                    <NavigationIcon name={d.kind === 'desktop' ? 'computer' : 'phone'} />
                    <b class="truncate">{name}</b>
                    {active && (
                      <i>
                        <NavigationIcon name="plus" />
                      </i>
                    )}
                  </span>
                  <span>
                    <b>{shortTime(ms)}</b>
                    <small>{pct}%</small>
                  </span>
                </button>
              )
            })}
          </div>
        ) : (
          <div class="listening-legend">
            {stats.local > 0 && (
              <span data-kind="local">
                <MusicSourceIcon kind="local" />
                {shortTime(focus?.localMs ?? stats.local)}
              </span>
            )}
            {stats.remote > 0 && (
              <span data-kind="remote">
                <MusicSourceIcon kind="jellyfin" />
                {shortTime(focus?.remoteMs ?? stats.remote)}
              </span>
            )}
          </div>
        )}
      </div>
      {stats.total > 0 ? (
        <>
          <div class="listening-plot" role="group" aria-label={year ? 'Listening by month' : 'Listening by day'}>
            <div class="listening-axis" aria-hidden="true">
              {[2, 1, 0].map((i) => (
                <span key={i}>{i ? shortTime(i * stats.tick) : '0'}</span>
              ))}
            </div>
            <div
              class="listening-bars"
              ref={plot}
              data-period={range.period}
              onMouseLeave$={() => (hover.value = undefined)}
            >
              {stats.bars.map((bar, i) => (
                <button
                  key={bar.date}
                  type="button"
                  aria-label={bar.title + ' · ' + listeningTime(bar.ms)}
                  data-listen-date={bar.date}
                  aria-pressed={bar.date === selected}
                  disabled={!bar.ms}
                  data-dim={focus && bar.date !== focus.date ? 'true' : undefined}
                  data-future={bar.date > range.end ? 'true' : undefined}
                  tabIndex={bar.date === (selected ?? stats.peak.date) ? 0 : -1}
                  onFocus$={() => (hover.value = bar.date)}
                  onBlur$={() => (hover.value = undefined)}
                  onMouseEnter$={() => {
                    if (bar.date <= range.end) hover.value = bar.date
                    else hover.value = undefined
                  }}
                  onClick$={() => {
                    hover.value = undefined
                    void props.onOpen$(bar.date)
                  }}
                >
                  <span class="listening-column">
                    {bar.remoteMs > 0 && (
                      <i data-kind="remote" style={{ height: (50 * bar.remoteMs) / stats.tick + '%' }} />
                    )}
                    {bar.localMs > 0 && (
                      <i data-kind="local" style={{ height: (50 * bar.localMs) / stats.tick + '%' }} />
                    )}
                  </span>
                  <span class="listening-date" data-minor={i % 5 !== 0 ? 'true' : undefined}>
                    {bar.label}
                  </span>
                </button>
              ))}
            </div>
          </div>
          <div class="listening-facts">
            <span aria-live="polite">
              {focus ? (
                <>
                  <strong>{focus.title}</strong> · {shortTime(focus.ms)}
                </>
              ) : (
                <>
                  Avg. <strong>{shortTime(stats.average)}</strong> / {unit}
                </>
              )}
            </span>
            {selected ? (
              <button
                type="button"
                class="listening-back"
                aria-label="Back to overview"
                onClick$={() => {
                  hover.value = undefined
                  void props.onOpen$()
                }}
              >
                Overview <NavigationIcon name="plus" />
              </button>
            ) : (
              <button
                type="button"
                aria-label={'Peak ' + unit + ' ' + stats.peak.title}
                onClick$={() => props.onOpen$(stats.peak.date)}
              >
                Peak{' '}
                <strong>
                  {formatDay(stats.peak.date, year ? { month: 'long' } : { month: 'short', day: 'numeric' })} ·{' '}
                  {shortTime(stats.peak.ms)}
                </strong>
                <NavigationIcon name="chevron" />
              </button>
            )}
          </div>
        </>
      ) : (
        <p class="listening-no-time">No listening time for this selection.</p>
      )}
    </section>
  )
})
