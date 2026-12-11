import { component$, useComputed$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'

import type { Song } from '~/App'
import { StoreContext } from '~/routes/layout'
import {
  jellyfinBrowseCache,
  jellyfinTrackDetails,
  parseJellyfinId,
  type JellyfinTrackDetails,
} from '~/services/jellyfin'

import { trackFacts } from './track-facts'

type Read = { state: 'pending' | 'failed' } | { state: 'ready'; data: JellyfinTrackDetails }

function factsList(rows: { label: string; value: string }[]) {
  return (
    <dl>
      {rows.map(({ label, value }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

const Notes = component$<{ label: string; value: string }>(({ label, value }) => {
  const expanded = useSignal(false)
  const long = value.length > 320
  return (
    <section class="playback-notes">
      <h3>{label}</h3>
      <p>{long && !expanded.value ? value.slice(0, 300).replace(/\s+\S*$/, '') + '…' : value}</p>
      {long && (
        <button
          type="button"
          aria-expanded={expanded.value}
          class="playback-link playback-accent-text"
          onClick$={() => (expanded.value = !expanded.value)}
        >
          {expanded.value ? 'Show less' : 'Read more'}
        </button>
      )}
    </section>
  )
})

export default component$<{ song: Song }>((props) => {
  const store = useContext(StoreContext)
  const read = useSignal<Read>()
  const retry = useSignal(0)
  const facts = useComputed$(() => trackFacts(props.song, read.value?.state === 'ready' ? read.value.data : undefined))
  useVisibleTask$(({ track, cleanup }) => {
    const id = track(() => props.song.id)
    if (!parseJellyfinId(id)) return
    const albumId = track(() => props.song.jellyfinAlbumId)
    const connection = track(() => store.musicSources.jellyfin)
    track(() => store.jellyfinCatalogRefreshKey)
    track(() => retry.value)
    if (connection.state !== 'ready') {
      read.value = connection.state === 'checking' ? { state: 'pending' } : undefined
      return
    }
    const cached = jellyfinBrowseCache.cachedPlayerDetails(id, albumId)
    if (cached) {
      read.value = { state: 'ready', data: cached }
      return
    }
    read.value = { state: 'pending' }
    let active = true
    const timer = setTimeout(async () => {
      try {
        const data = await jellyfinTrackDetails(id, albumId)
        if (active) read.value = { state: 'ready', data }
      } catch {
        if (active) read.value = { state: 'failed' }
      }
    }, 120)
    cleanup(() => {
      active = false
      clearTimeout(timer)
    })
  })

  const { recording, audio, notes } = facts.value
  const empty = !recording.length && !audio.length && !notes.length
  return (
    <section class="playback-pane playback-details" aria-label="Track details">
      {recording.length > 0 && factsList(recording)}
      {notes.map(({ label, value }) => (
        <Notes key={label} label={label} value={value} />
      ))}
      {audio.length > 0 && (
        <section>
          <h3>Source audio</h3>
          {factsList(audio)}
        </section>
      )}
      {read.value?.state === 'pending' ? (
        <p role="status">Reading Jellyfin details…</p>
      ) : read.value?.state === 'failed' ? (
        <p role="status">
          Extra details unavailable.{' '}
          <button class="playback-link playback-accent-text" type="button" onClick$={() => retry.value++}>
            Try again
          </button>
        </p>
      ) : (
        empty && <p>No additional details for this track.</p>
      )}
    </section>
  )
})
