import { $, component$, useComputed$, useContext, useStore, useSignal, useVisibleTask$ } from '@builder.io/qwik'

import type { PlaybackTrackView, Song } from '~/App'
import { ArtistCredits } from '~/components/library/ArtistCredits'
import { TrackSourceIcon } from '~/components/library/MusicSourceIcon'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { artistCredits } from '~/services/library-destination'
import { VISIBLE_QUEUE_LIMIT, playbackSong, playbackTrackStatus, playbackTrackTitle } from '~/services/playback-view'
import { playbackSourceCopy } from '~/utils/PlaybackSource'

import Cover from './cover'
import PlaybackLink from './playback-link'

const QUEUE_ERROR_MESSAGE = 'Jukebox could not update the queue.'
const ACTION_CLASS = 'playback-interactive rounded px-2 py-1 text-caption'
const PLAYBACK_ERROR_MESSAGE = 'Jukebox could not play that track.'

function formatDuration(song: Song): string {
  const parts = song.duration.split(':').map(Number)
  if (parts.length < 2 || parts.length > 3 || parts.some((part) => !Number.isFinite(part))) return ''
  const totalSeconds = Math.max(0, Math.round(parts.reduce((seconds, part) => seconds * 60 + part, 0)))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`
}

function queueTrack(track: PlaybackTrackView, number?: number) {
  const song = playbackSong(track)
  const title = playbackTrackTitle(track)
  return (
    <div class="playback-queue-track">
      {number && !song?.visualsPath ? (
        <span class="playback-queue-index" aria-hidden="true">
          {number}
        </span>
      ) : (
        <Cover song={song} thumbnail />
      )}
      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 items-center gap-1.5">
          <span class="playback-upcoming-title truncate" title={title}>
            {title}
          </span>
          {!number && <TrackSourceIcon id={track.id} />}
        </div>
        {song ? (
          <ArtistCredits credits={artistCredits(song)} class="block truncate" />
        ) : (
          <span class="block truncate" title={playbackTrackStatus(track)}>
            {playbackTrackStatus(track)}
          </span>
        )}
      </div>
      <span class="playback-queue-duration">{song && formatDuration(song)}</span>
    </div>
  )
}

export default component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const state = useStore({ action: '', error: '' })
  const upcomingSelections = useComputed$(() =>
    store.playback.upcomingIndices.map((contextIndex) => ({ contextIndex, song: store.playback.context[contextIndex] }))
  )
  const sourceCopy = useComputed$(() => {
    const { source, context } = store.playback
    if (source && (source.jellyfinCollectionId || (source.kind !== 'artist' && source.kind !== 'album')))
      return playbackSourceCopy(source, [])
    const songs: Song[] = []
    for (const track of context) {
      const song = playbackSong(track)
      if (!song) return playbackSourceCopy(source, [])
      songs.push(song)
    }
    return playbackSourceCopy(source, songs)
  })
  const continuationNotice = useComputed$(() => store.playback.source?.continuationNotice)
  const hasExplicitQueue = useComputed$(() => store.playback.queue.length > 0)
  const visibleQueue = useComputed$(() => store.playback.queue.slice(0, VISIBLE_QUEUE_LIMIT))
  const list = useSignal<HTMLOListElement>()
  useVisibleTask$(({ track, cleanup }) => {
    const root = track(() => list.value)
    const entries = track(() => visibleQueue.value)
    if (!root || !entries.some((e) => e.track.state === 'unresolved')) return
    const observer = new IntersectionObserver(
      (changes) => {
        const indices = changes
          .filter((e) => e.isIntersecting)
          .map((e) => Number((e.target as HTMLElement).dataset.queueIndex))
        if (indices.length) void storeActions.loadQueueThrough(Math.max(...indices))
      },
      { root: root.closest('.playback-pane'), rootMargin: '60px 0px' }
    )
    for (const row of root.querySelectorAll('[data-queue-index]')) observer.observe(row)
    cleanup(() => observer.disconnect())
  })
  const busy = useComputed$(() => Boolean(state.action))

  const clearQueue = $(async () => {
    if (state.action) return
    state.action = 'clear'
    state.error = ''
    try {
      await storeActions.clearUpcoming()
    } catch {
      state.error = QUEUE_ERROR_MESSAGE
    } finally {
      state.action = ''
    }
  })

  const undoQueueEdit = $(async () => {
    if (state.action) return
    state.action = 'undo'
    state.error = ''
    try {
      await storeActions.undoQueueEdit()
    } catch {
      state.error = QUEUE_ERROR_MESSAGE
    } finally {
      state.action = ''
    }
  })

  const removeEntry = $(async (entryId: string) => {
    if (state.action) return
    state.action = `remove:${entryId}`
    state.error = ''
    try {
      await storeActions.removeQueuedSong(entryId)
    } catch {
      state.error = QUEUE_ERROR_MESSAGE
    } finally {
      state.action = ''
    }
  })

  const moveEntry = $(async (entryId: string, beforeEntryId?: string | null) => {
    if (state.action) return
    state.action = `move:${entryId}`
    state.error = ''
    try {
      await storeActions.moveQueuedSong(entryId, beforeEntryId)
    } catch {
      state.error = QUEUE_ERROR_MESSAGE
    } finally {
      state.action = ''
    }
  })

  const playUpcoming = $(async (contextIndex: number) => {
    state.error = ''
    try {
      await storeActions.playContextTrack(contextIndex)
    } catch {
      state.error = PLAYBACK_ERROR_MESSAGE
    }
  })

  return (
    <section class="playback-queue" aria-label={hasExplicitQueue.value ? 'Queued tracks' : 'Upcoming tracks'}>
      <div class="playback-queue-heading">
        <h2 class="truncate" title={hasExplicitQueue.value ? 'Manually queued' : sourceCopy.value.description}>
          {hasExplicitQueue.value ? (
            `${store.playback.queue.length} queued ${store.playback.queue.length === 1 ? 'track' : 'tracks'}`
          ) : (
            <PlaybackLink href={sourceCopy.value.href} title={sourceCopy.value.heading}>
              {sourceCopy.value.heading}
            </PlaybackLink>
          )}
        </h2>
        <div class="flex shrink-0 items-center gap-1">
          {store.playback.canUndoQueueEdit && (
            <button class={`${ACTION_CLASS} playback-accent-text`} onClick$={undoQueueEdit} disabled={busy.value}>
              Undo
            </button>
          )}
          {hasExplicitQueue.value && (
            <button class={ACTION_CLASS} onClick$={clearQueue} disabled={busy.value}>
              Clear
            </button>
          )}
        </div>
      </div>

      {state.error && (
        <p role="alert" class="playback-queue-error">
          {state.error}
        </p>
      )}

      {continuationNotice.value && (
        <div class="px-2 py-2" role="status">
          {continuationNotice.value.state === 'limit' ? (
            <p>Playback is limited to 10,000 songs from this selection.</p>
          ) : (
            <>
              <p>{continuationNotice.value.message}</p>
              {continuationNotice.value.state === 'retry' && (
                <button class={`${ACTION_CLASS} playback-accent-text`} onClick$={storeActions.nextSong}>
                  Retry next track
                </button>
              )}
            </>
          )}
        </div>
      )}

      {hasExplicitQueue.value ? (
        <ol ref={list}>
          {visibleQueue.value.map((entry, index) => {
            const title = playbackTrackTitle(entry.track)
            return (
              <li
                class="playback-manual-row"
                key={entry.entryId}
                data-queue-index={entry.track.state === 'unresolved' ? index : undefined}
                onFocusin$={() => entry.track.state === 'unresolved' && storeActions.loadQueueThrough(index)}
              >
                {queueTrack(entry.track)}
                <details>
                  <summary class="playback-interactive" aria-label={`Actions for ${title}`} title="Queue actions">
                    <span aria-hidden="true">•••</span>
                  </summary>
                  <div class="mt-1 flex justify-end gap-1" aria-label={`Queue actions for ${title}`}>
                    {entry.track.state === 'unavailable' && (
                      <button class={ACTION_CLASS} onClick$={() => storeActions.retryTrackMetadata(entry.track.id)}>
                        Retry
                      </button>
                    )}
                    <button
                      class={ACTION_CLASS}
                      disabled={busy.value || index === 0}
                      onClick$={() => moveEntry(entry.entryId, store.playback.queue[index - 1]?.entryId)}
                      aria-label={`Move ${title} up`}
                    >
                      Up
                    </button>
                    <button
                      class={ACTION_CLASS}
                      disabled={busy.value || index === store.playback.queue.length - 1}
                      onClick$={() => moveEntry(entry.entryId, store.playback.queue[index + 2]?.entryId || null)}
                      aria-label={`Move ${title} down`}
                    >
                      Down
                    </button>
                    <button
                      class={`${ACTION_CLASS} playback-remove`}
                      disabled={busy.value}
                      onClick$={() => removeEntry(entry.entryId)}
                      aria-label={`Remove ${title} from the queue`}
                    >
                      {entry.track.state === 'unavailable' ? 'Skip' : 'Remove'}
                    </button>
                  </div>
                </details>
              </li>
            )
          })}
        </ol>
      ) : upcomingSelections.value.length ? (
        <ol>
          {upcomingSelections.value.map(({ contextIndex, song: track }, index) => {
            const title = playbackTrackTitle(track)
            return (
              <li
                class="playback-upcoming-row"
                key={`upcoming-song-${track.id}-${contextIndex}`}
                tabIndex={0}
                title={`Double-click to play ${title}`}
                onDblClick$={() => playUpcoming(contextIndex)}
                onKeyDown$={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    void playUpcoming(contextIndex)
                  }
                }}
              >
                {queueTrack(track, index + 1)}
              </li>
            )
          })}
        </ol>
      ) : (
        <p class="playback-queue-empty">
          {store.playback.current ? 'No more tracks in this selection.' : 'Choose a track to start listening.'}
        </p>
      )}

      {store.playback.queue.length > VISIBLE_QUEUE_LIMIT && (
        <p class="py-2 text-center">
          Showing the first {VISIBLE_QUEUE_LIMIT} of {store.playback.queue.length} queued tracks.
        </p>
      )}
    </section>
  )
})
