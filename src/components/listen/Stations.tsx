import { $, component$, useComputed$, useSignal } from '@builder.io/qwik'
import { convertFileSrc } from '@tauri-apps/api/core'

import { CatalogTrackTable, useCatalogTracks } from '~/components/library'
import { RefreshIcon } from '~/components/svg/RefreshIcon'
import { groupSong, type ListenSession, type ListenStation } from '~/services/catalog-groups'
import { parseJellyfinId } from '~/services/jellyfin'

import { ListenActions, ShuffleButton, useListenKeys } from './shared'

const stations = [
  ['favorites', 'Favorites', 'Songs you’ve starred in Jukebox.'],
  ['familiar', 'Familiar', 'Your most frequently finished tracks.'],
  ['blend', 'A little of both', 'Familiar tracks mixed with music outside your listening history.'],
  ['deepCuts', 'Deep cuts', 'Tracks you’ve heard the least, among those you’ve played.'],
  ['unplayed', 'Unplayed', 'Tracks with no plays in your Jukebox history.'],
] as const satisfies ReadonlyArray<readonly [ListenStation, string, string]>

export const Radio = component$(() => {
  const dial = useSignal(2)
  const seed = useSignal(Math.floor(Date.now() / 86400000))
  const tracks = useCatalogTracks({
    listen: useComputed$(() => ({ kind: 'radio' as const, station: stations[dial.value][0], seed: seed.value })),
  })
  const artwork = useComputed$(() => {
    const paths = new Set<string>()
    for (const item of tracks.state.pages['0'] ?? []) {
      if (item.kind !== 'tracks') continue
      const song = groupSong(item)
      if (song.visualsPath) paths.add(parseJellyfinId(song.id) ? song.visualsPath : convertFileSrc(song.visualsPath))
      if (paths.size === 3) break
    }
    return [...paths].reverse()
  })
  const move = $((step: number) => {
    dial.value = Math.min(stations.length - 1, Math.max(0, dial.value + step))
  })
  useListenKeys(move)
  const [station, title, description] = stations[dial.value]
  return (
    <>
      <div class="listen-controls">
        <h2>Library radio</h2>
        <ShuffleButton label="New mix" onPick$={$(() => seed.value++)} />
      </div>
      <section class="listen-radio" aria-label="Tune your mix">
        <div class="listen-radio-title">
          <div class="listen-deck" aria-hidden="true">
            {artwork.value.map((src) => (
              <img key={src} src={src} alt="" decoding="async" onError$={(_, img) => (img.hidden = true)} />
            ))}
          </div>
          <div>
            <h3>{title}</h3>
            <p>{description}</p>
          </div>
        </div>
        <div class="listen-tuner">
          <div class="listen-frequency" style={{ '--tuning': dial.value * 25 + '%' }}>
            <input
              type="range"
              aria-label="Radio station"
              min={0}
              max={stations.length - 1}
              step={1}
              value={dial.value}
              aria-valuetext={title}
              onInput$={(_, field) => (dial.value = field.valueAsNumber)}
            />
          </div>
          <div class="listen-labels">
            {stations.map(([id, label], index) => (
              <button type="button" aria-pressed={id === station} key={id} onClick$={() => (dial.value = index)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </section>
      <div class="listen-summary">
        <p aria-live="polite">
          {tracks.reportedCount.value !== undefined
            ? `${tracks.total.value} ${tracks.total.value === 1 ? 'track' : 'tracks'}`
            : ''}
        </p>
        <ListenActions tracks={tracks} label="Play mix" />
      </div>
      <CatalogTrackTable
        tracks={tracks}
        emptyMessage={
          station === 'favorites'
            ? 'Star a track to start a favorites mix.'
            : 'No matching tracks. Try another station.'
        }
      />
    </>
  )
})

function sessionDetail(session: ListenSession) {
  return (
    session.count +
    (session.count === 1 ? ' track' : ' tracks') +
    ' · ' +
    Math.max(1, Math.round(session.listenedMs / 60000)) +
    ' min listened'
  )
}

function sessionName(session: ListenSession) {
  return new Date(session.startedAt).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

export const Rewind = component$(() => {
  const selected = useSignal<number>()
  const tracks = useCatalogTracks({
    listen: useComputed$(() => ({ kind: 'rewind' as const, session: selected.value })),
  })
  const sessions = useComputed$(() => [...(tracks.state.metadata?.sessions ?? [])].reverse())
  const position = useComputed$(() =>
    selected.value === undefined ? sessions.value.length - 1 : sessions.value.findIndex((s) => s.id === selected.value)
  )
  const move = $((step: number) => {
    const list = sessions.value
    if (list.length) selected.value = list[Math.max(0, Math.min(list.length - 1, position.value + step))].id
  })
  useListenKeys(move)
  const current = sessions.value[position.value]
  const longest = Math.max(1, ...sessions.value.map((s) => s.listenedMs))
  return (
    <>
      <div class="listen-controls">
        <h2>Listening sessions</h2>
        <button
          type="button"
          class="listen-icon"
          aria-label="Refresh listening sessions"
          title="Refresh listening sessions"
          onClick$={() => {
            if (selected.value !== undefined) selected.value = undefined
            else void tracks.refresh()
          }}
        >
          <RefreshIcon />
        </button>
      </div>
      {sessions.value.length > 0 && (
        <>
          <div class="listen-timeline" role="group" aria-label="Recent sessions">
            {sessions.value.map((session, i) => (
              <button
                type="button"
                key={session.id}
                aria-label={sessionName(session)}
                title={sessionName(session)}
                aria-pressed={i === position.value}
                onClick$={() => (selected.value = session.id)}
              >
                <span
                  style={{ height: `${Math.max(4, (session.listenedMs / longest) * 80)}%` }}
                  data-color={session.id % 10}
                />
                <small>{new Date(session.startedAt).getDate()}</small>
              </button>
            ))}
          </div>
          <div class="listen-summary">
            <div class="listen-title" aria-live="polite">
              <h2>{current ? sessionName(current) : 'Choose a session'}</h2>
              {current && <p>{sessionDetail(current)}</p>}
            </div>
            <ListenActions tracks={tracks} label="Replay" />
          </div>
        </>
      )}
      <CatalogTrackTable
        tracks={tracks}
        emptyMessage={
          sessions.value.length ? 'Select a session above to replay it.' : 'Music you play in Jukebox will appear here.'
        }
      />
    </>
  )
})
