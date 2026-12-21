import { $, component$, useComputed$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'
import { Link, type DocumentHead } from '@builder.io/qwik-city'
import { listen } from '@tauri-apps/api/event'

import { CatalogTrackTable, useCatalogTracks } from '~/components/library'
import { GroupedCatalogFeedback } from '~/components/library/GroupedCatalogFeedback'
import { LibraryScopeNotice } from '~/components/library/LibraryScopeNotice'
import { ListeningChart } from '~/components/listen/ListeningChart'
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
  dayKey,
  formatDay,
  listeningRange,
  listeningTime,
  shortTime,
  periods,
  shiftPeriod,
  listeningSummary,
  type Period,
} from '~/services/listening'
import { musicScope } from '~/services/music-sources'

import '~/components/listen/listen.css'

const DayTracks = component$<{ day: ListeningDay; desktop?: string; source?: 'jellyfin' | 'local' }>((props) => {
  // Freeze the day's last entry so playing it can't grow its own queue or move the cursor.
  const day = useSignal(props.day).value
  const tracks = useCatalogTracks({
    listen: useSignal({
      kind: 'day' as const,
      date: day.date,
      through: day.through,
      sourceKind: props.source,
    }),
  })
  const plays = props.source ? tracks.reportedCount.value : day.plays
  return (
    <>
      <div class="listening-day-head">
        <div aria-live="polite">
          <h2>{formatDay(day.date)}</h2>
          <p>
            {props.desktop && props.desktop + ' · '}
            {plays !== undefined && (plays === 1 ? '1 listen · ' : plays + ' listens · ')}
            {listeningTime(
              (props.source === 'local' ? 0 : day.jellyfinMs) + (props.source === 'jellyfin' ? 0 : day.localMs)
            )}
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

  const range = useComputed$(() => listeningRange(period.value, anchor.value ?? props.today, props.today))
  const catalog = useGroupedCatalog({ view: 'tracks', listen: useComputed$(() => range.value.query) })
  const { state, reportedCount, query, refresh } = catalog
  const deviceId = useSignal<string>()
  const graph = useComputed$(() => listeningSummary(range.value, props.today, state.metadata?.overview, deviceId.value))
  const chooseDevice = $((id?: string) => {
    deviceId.value = id
    selected.value = undefined
  })
  useVisibleTask$(({ cleanup }) => {
    const subscription = listen('companion://listening', async () => {
      await refresh()
      if (
        deviceId.value &&
        deviceId.value !== 'local' &&
        !state.metadata?.overview?.devices?.some((d) => d.deviceId === deviceId.value)
      ) {
        await chooseDevice()
      }
    }).catch((error) => console.error('Could not subscribe to paired listening changes.', error))
    cleanup(() => void subscription.then((unsubscribe) => unsubscribe?.()))
  })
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
  })
  const open = $((date?: number) => {
    if (!date) {
      selected.value = undefined
      return
    }
    if (period.value === 'Year') return browse('Month', date)
    selected.value = date
  })
  const move = $((step: number) => {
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
  const shared = stats.devices.length > 0
  const desktop = stats.devices.find((d) => d.kind === 'desktop')
  const detail = year ? undefined : stats.bars.find((bar) => bar.ms && bar.date === selected.value)
  const source = shared ? (stats.privateFiles ? 'local' : 'jellyfin') : undefined
  const day =
    detail && !stats.phoneOnly
      ? overview?.days.find(
          (d) => d.date === detail.date && (!source || (source === 'local' ? d.localMs : d.jellyfinMs) > 0)
        )
      : undefined
  const current = span.last >= props.today
  const name = stats.devices.find((d) => d.deviceId === stats.selectedId)?.name
  const computer = desktop?.name ?? 'Desktop'
  const sharedRankings = stats.sharedRankings && !stats.privateFiles && stats.selectedId !== desktop?.deviceId
  const hours = overview?.hours.map((ms, i) =>
    !shared ? ms : stats.privateFiles ? (overview.localHours?.[i] ?? 0) : ms - (overview.localHours?.[i] ?? 0)
  )
  return (
    <>
      <PageToolbar title="Listen" id="listen-heading" />
      <LibraryScopeNotice />
      <div class="listening-range">
        <h2 class="listening-period">
          {span.label}
          <NavigationIcon name="chevron" />
          <select
            aria-label="Listening period"
            value={period.value}
            onChange$={(_, el) => {
              void browse(el.value as Period, selected.value ?? anchor.value)
              el.closest<HTMLElement>('.listen')?.focus({ preventScroll: true })
            }}
          >
            {periods.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </h2>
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
      {(stats.total > 0 || shared || stats.scope?.plays) && overview ? (
        <div class="listening-body" data-detail={day ? 'true' : undefined}>
          <ListeningChart
            key={span.label}
            stats={stats}
            range={span}
            selected={selected.value}
            onOpen$={open}
            onDevice$={chooseDevice}
          />
          {detail ? (
            !day && (
              <div class="listening-day-head">
                <div aria-live="polite">
                  <h2>
                    {detail.title} · {shortTime(detail.ms)}
                  </h2>
                  <p>
                    {stats.privateFiles
                      ? 'No available local tracks.'
                      : 'Replay is available for listening on this computer.'}
                  </p>
                </div>
              </div>
            )
          ) : (
            <>
              {shared && (
                <div class="listening-breakdown">
                  <h2>
                    {stats.privateFiles
                      ? 'Local files'
                      : stats.phoneOnly
                        ? name
                        : sharedRankings
                          ? 'Jellyfin rankings'
                          : 'On this ' + computer}
                  </h2>
                  {!stats.phoneOnly && (stats.localFiles > 0 || stats.privateFiles) && (
                    <button
                      class="page-utility-button"
                      type="button"
                      onClick$={() => chooseDevice(stats.privateFiles ? undefined : 'local')}
                    >
                      {stats.privateFiles ? 'Back to Jellyfin' : shortTime(stats.localFiles) + ' from local files'}{' '}
                      <NavigationIcon name="chevron" />
                    </button>
                  )}
                </div>
              )}
              {stats.phoneOnly && !sharedRankings && stats.topDays.length > 0 && (
                <div class="listening-top-days">
                  <h2>Top days</h2>
                  {stats.topDays.map((d) => (
                    <button type="button" key={d.date} onClick$={() => (year ? browse('Month', d.date) : open(d.date))}>
                      {formatDay(d.date)} <strong>{shortTime(d.ms)}</strong>
                    </button>
                  ))}
                </div>
              )}
              <Rankings state={state} range={span} stats={stats} />
              {shared &&
                !stats.privateFiles &&
                stats.selectedId !== desktop?.deviceId &&
                (!sharedRankings || stats.incomplete) && (
                  <p class="listening-note">
                    {stats.awaitingPhone ? (
                      'On iPhone, open Listening and tap the sync status to share rankings.'
                    ) : (
                      <>
                        {sharedRankings
                          ? 'Rankings include only shared songs available in your catalog. '
                          : 'Share song rankings on both devices to include phone plays. '}
                        <Link href="/remote/">Playback devices</Link>
                      </>
                    )}
                  </p>
                )}
              {!stats.phoneOnly && hours?.some((ms) => ms > 0) && (
                <ListeningPattern hours={hours} device={desktop?.name} />
              )}
              <p class="listening-note">
                Plays count at 30 seconds or halfway through a shorter song. New artists are first heard in the
                available history. Rediscovered albums return after 30 days away.
                {shared ? ' Devices share up to 365 days of Jellyfin activity.' : ''}
              </p>
            </>
          )}
        </div>
      ) : reportedCount.value === 0 ? (
        <EmptyState message={`No listening history for ${span.label}.`} />
      ) : null}
      {day && <DayTracks key={day.date + '/' + source} day={day} desktop={desktop?.name} source={source} />}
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
