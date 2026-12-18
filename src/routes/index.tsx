import { $, component$, useComputed$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import { CatalogTrackTable, useCatalogTracks } from '~/components/library'
import { GroupedCatalogFeedback } from '~/components/library/GroupedCatalogFeedback'
import { LibraryScopeNotice } from '~/components/library/LibraryScopeNotice'
import { MusicSourceIcon } from '~/components/library/MusicSourceIcon'
import { ListeningPattern } from '~/components/listen/ListeningPattern'
import { Rankings } from '~/components/listen/Rankings'
import { ListenActions, useListenKeys } from '~/components/listen/shared'
import { EmptyState } from '~/components/Shared/EmptyState'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { useGroupedCatalog } from '~/hooks/useGroupedCatalog'
import { StoreContext } from '~/routes/layout'
import type { ListeningDay } from '~/services/catalog-groups'
import {
  activity,
  dayKey,
  formatDay,
  listeningRange,
  listeningTime,
  periods,
  shiftPeriod,
  timeChange,
  type Period,
} from '~/services/listening'
import { musicScope } from '~/services/music-sources'

import '~/components/listen/listen.css'

const DayTracks = component$<{ day: ListeningDay }>((props) => {
  // Freeze the day's last entry so playing it can't grow its own queue or move the cursor.
  const day = useSignal(props.day).value
  const tracks = useCatalogTracks({
    listen: useSignal({ kind: 'day' as const, date: day.date, through: day.through }),
  })
  return (
    <>
      <div class="listening-day-head">
        <div aria-live="polite">
          <h2>{formatDay(day.date)}</h2>
          <p>
            {day.plays === 1 ? '1 listen' : day.plays + ' listens'} · {listeningTime(day.localMs + day.jellyfinMs)}
          </p>
        </div>
        <ListenActions tracks={tracks} label="Replay day" />
      </div>
      <CatalogTrackTable tracks={tracks} emptyMessage="No tracks available for this day." />
    </>
  )
})

const ListeningHistory = component$<{ today: number }>((props) => {
  const store = useContext(StoreContext)
  const period = useSignal<Period>('Month')
  const anchor = useSignal<number>()
  const selected = useSignal<number>()
  const hover = useSignal<number>()
  const range = useComputed$(() => listeningRange(period.value, anchor.value ?? props.today, props.today))
  const catalog = useGroupedCatalog({ view: 'tracks', listen: useComputed$(() => range.value.query) })
  const { state, reportedCount, query, refresh } = catalog
  const graph = useComputed$(() => activity(range.value, state.metadata?.overview?.days ?? []))
  useVisibleTask$(({ track, cleanup }) => {
    if (track(() => store.playback.isPaused) || !track(() => range.value.end === props.today)) return
    const timer = setInterval(() => {
      if (!document.hidden && state.status === 'ready') void refresh()
    }, 30000)
    cleanup(() => clearInterval(timer))
  })

  const browse = $((view: Period, date?: number) => {
    anchor.value = date
    period.value = view
    selected.value = undefined
    hover.value = undefined
  })
  const open = $((date: number) => {
    hover.value = undefined
    if (period.value === 'Year') return browse('Month', date)
    selected.value = date
  })
  const move = $((step: number) => {
    hover.value = undefined
    if (!step) {
      selected.value = undefined
      return
    }
    const available = graph.value.bars.filter((bar) => bar.ms > 0)
    if (!available.length) return
    const position = available.findIndex((b) => b.date === selected.value)
    const index =
      position < 0
        ? step < 0
          ? available.length - 1
          : 0
        : Math.max(0, Math.min(available.length - 1, position + step))
    selected.value = available[index].date
    if (period.value === 'Year')
      document
        .querySelector<HTMLButtonElement>(`[data-listen-date="${selected.value}"]`)
        ?.focus({ preventScroll: true })
  })
  useListenKeys(move)
  const span = range.value
  const stats = graph.value
  const year = period.value === 'Year'
  const overview = state.metadata?.overview
  const day = year ? undefined : overview?.days.find((d) => d.date === selected.value)
  const highlighted = stats.bars.find((b) => b.ms && b.date === (hover.value ?? (year ? selected.value : undefined)))
  const comparison = timeChange(stats.total, overview?.previousMs ?? 0)
  const current = span.last >= props.today
  return (
    <>
      <PageToolbar title="Listen" id="listen-heading">
        <div class="toolbar-views" role="group" aria-label="Listening period">
          {periods.map((item) => (
            <button
              type="button"
              key={item}
              aria-pressed={period.value === item}
              onClick$={(_, button) => {
                void browse(item, selected.value ?? anchor.value)
                button.closest<HTMLElement>('.listen')?.focus({ preventScroll: true })
              }}
            >
              {item}
            </button>
          ))}
        </div>
      </PageToolbar>
      <LibraryScopeNotice />
      <div class="listening-range">
        <h2>{span.label}</h2>
        <div class="listening-nav">
          {!current && (
            <button type="button" class="page-utility-button" onClick$={() => browse(period.value)}>
              Today
            </button>
          )}
          <button
            type="button"
            class="sidebar-icon-action"
            aria-label={`Previous ${period.value.toLowerCase()}`}
            onClick$={() => browse(period.value, shiftPeriod(period.value, span.start, -1))}
          >
            <NavigationIcon name="chevron" />
          </button>
          <button
            type="button"
            class="sidebar-icon-action"
            aria-label={`Next ${period.value.toLowerCase()}`}
            disabled={current}
            onClick$={() => browse(period.value, shiftPeriod(period.value, span.start, 1))}
          >
            <NavigationIcon name="chevron" />
          </button>
        </div>
      </div>
      <GroupedCatalogFeedback state={state} query={query.value} onRetry$={refresh} />
      {stats.total > 0 && overview ? (
        <div class="listening-body" data-detail={day ? 'true' : undefined}>
          <section class="listening-chart" aria-label="Listening time">
            <div class="listening-caption">
              <div class="listening-metric">
                <strong>{highlighted ? highlighted.title : listeningTime(stats.total)}</strong>
                <span>
                  {highlighted
                    ? listeningTime(highlighted.ms)
                    : comparison
                      ? `${comparison} vs last ${period.value.toLowerCase()}${current ? ' to date' : ''}`
                      : 'listened'}
                </span>
              </div>
              <div class="listening-legend">
                {stats.local > 0 && (
                  <span data-kind="local">
                    <MusicSourceIcon kind="local" />
                    {listeningTime(highlighted?.localMs ?? stats.local)}
                  </span>
                )}
                {stats.remote > 0 && (
                  <span data-kind="remote">
                    <MusicSourceIcon kind="jellyfin" />
                    {listeningTime(highlighted?.remoteMs ?? stats.remote)}
                  </span>
                )}
              </div>
            </div>
            <div class="listening-plot" role="group" aria-label={year ? 'Listening by month' : 'Listening by day'}>
              <div class="listening-axis" aria-hidden="true">
                {[3, 2, 1, 0].map((i) => (
                  <span key={i}>{i ? listeningTime(i * stats.tick) : '0'}</span>
                ))}
              </div>
              <div class="listening-bars" data-period={period.value} onMouseLeave$={() => (hover.value = undefined)}>
                {stats.bars.map((bar, i) => {
                  const name = `${bar.title} · ${listeningTime(bar.ms)}`
                  return (
                    <button
                      key={bar.date}
                      type="button"
                      aria-label={name}
                      data-listen-date={bar.date}
                      aria-pressed={bar.date === selected.value}
                      disabled={!bar.ms}
                      data-future={bar.date > span.end ? 'true' : undefined}
                      tabIndex={bar.date === (selected.value ?? stats.peak.date) ? 0 : -1}
                      onFocus$={() => (hover.value = bar.date)}
                      onBlur$={() => (hover.value = undefined)}
                      onMouseEnter$={() => (hover.value = bar.date)}
                      onClick$={() => open(bar.date)}
                    >
                      <span class="listening-column">
                        {bar.remoteMs > 0 && (
                          <i data-kind="remote" style={{ height: (100 * bar.remoteMs) / (stats.tick * 3) + '%' }} />
                        )}
                        {bar.localMs > 0 && (
                          <i data-kind="local" style={{ height: (100 * bar.localMs) / (stats.tick * 3) + '%' }} />
                        )}
                      </span>
                      <span class="listening-date" data-minor={i % 5 !== 0 ? 'true' : undefined}>
                        {bar.label}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          </section>
          {day ? (
            <button type="button" class="listening-back" onClick$={() => (selected.value = undefined)}>
              <NavigationIcon name="chevron" />
              Back to overview
            </button>
          ) : (
            <>
              <div class="listening-facts">
                <span>
                  <strong>{overview.tracks}</strong> {overview.tracks === 1 ? 'song' : 'songs'}
                </span>
                <span>
                  <strong>{overview.artists}</strong> {overview.artists === 1 ? 'artist' : 'artists'}
                </span>
                <span>
                  <strong>{overview.days.length}</strong> {overview.days.length === 1 ? 'day' : 'days'} listening
                </span>
                {stats.streak > 1 && (
                  <span>
                    <strong>{stats.streak} days</strong> in a row
                  </span>
                )}
                <button type="button" onClick$={() => open(stats.peak.date)}>
                  Peak {year ? 'month' : 'day'}{' '}
                  <strong>
                    {formatDay(stats.peak.date, year ? { month: 'long' } : { month: 'short', day: 'numeric' })}
                  </strong>{' '}
                  · {listeningTime(stats.peak.ms)}
                  <NavigationIcon name="chevron" />
                </button>
              </div>
              <Rankings state={state} />
              <ListeningPattern hours={overview.hours} />
              <p class="listening-note">
                Ranked by time listened in Jukebox. Each listen counts toward the day it started. History keeps the
                latest 10,000 plays.
              </p>
            </>
          )}
        </div>
      ) : reportedCount.value === 0 ? (
        <EmptyState message={`No listening history for ${span.label}.`} />
      ) : null}
      {day && <DayTracks key={day.date} day={day} />}
    </>
  )
})

export default component$(() => {
  const store = useContext(StoreContext)
  const today = useSignal<number>()
  useVisibleTask$(
    ({ cleanup }) => {
      const update = () => (today.value = dayKey(new Date()))
      update()
      const timer = setInterval(update, 60000)
      document.addEventListener('visibilitychange', update)
      cleanup(() => {
        clearInterval(timer)
        document.removeEventListener('visibilitychange', update)
      })
    },
    { strategy: 'document-ready' }
  )
  return (
    <section class="desktop-page listen" tabIndex={-1} aria-labelledby="listen-heading">
      {today.value && <ListeningHistory today={today.value} key={JSON.stringify(musicScope(store.musicSources))} />}
    </section>
  )
})
export const head: DocumentHead = { title: 'Listen · Jukebox' }
