import { $, component$, useComputed$, useContext, useStore } from '@builder.io/qwik'

import type { PlaybackTrackView, Song } from '~/App'
import { ArtistCredits } from '~/components/library/ArtistCredits'
import { TrackSourceIcon } from '~/components/library/MusicSourceIcon'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { artistCredits } from '~/services/library-destination'
import { playbackSong, playbackTrackStatus, playbackTrackTitle } from '~/services/playback-view'
import { playbackSourceCopy } from '~/utils/PlaybackSource'
import { getUpcomingSongSelections } from '~/utils/Songs'

import PlaybackLink from './playback-link'

const QUEUE_ERROR_MESSAGE = 'Jukebox could not update the queue.'
const VISIBLE_QUEUE_LIMIT = 100
const ACTION_CLASS = 'playback-interactive rounded px-2 py-1 text-[11px]'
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

const TrackSubtitle = component$<{ track: PlaybackTrackView }>(({ track }) => {
  const song = playbackSong(track)
  return song ? (
    <ArtistCredits credits={artistCredits(song)} class="block truncate text-[11px] leading-4 text-slate-500" />
  ) : (
    <span class="block text-[11px] leading-4 text-slate-500">{playbackTrackStatus(track)}</span>
  )
})

export default component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const state = useStore({ action: '', error: '' })
  const upcomingSelections = useComputed$(() =>
    getUpcomingSongSelections(store.playback.context, store.playback.currentContextIndex)
  )
  const sourceCopy = useComputed$(() =>
    playbackSourceCopy(
      store.playback.source,
      store.playback.context.flatMap((track) => playbackSong(track) ?? [])
    )
  )
  const continuationNotice = useComputed$(() => store.playback.source?.continuationNotice)
  const hasExplicitQueue = useComputed$(() => store.playback.queue.length > 0)
  const visibleQueue = useComputed$(() => store.playback.queue.slice(0, VISIBLE_QUEUE_LIMIT))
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
    <section class="p-3" aria-label={hasExplicitQueue.value ? 'Queued tracks' : 'Upcoming tracks'}>
      <div class="flex min-h-8 items-center justify-between gap-2 border-b border-slate-800 pb-2">
        <div class="min-w-0">
          <h2
            class="truncate text-xs font-semibold text-slate-200"
            title={hasExplicitQueue.value ? 'Up next' : `Browse ${sourceCopy.value.heading}`}
          >
            {hasExplicitQueue.value ? (
              'Up next'
            ) : (
              <PlaybackLink href={sourceCopy.value.href}>{sourceCopy.value.heading}</PlaybackLink>
            )}
          </h2>
          <p class="mt-0.5 text-[10px] text-slate-500">
            {hasExplicitQueue.value
              ? `${store.playback.queue.length} manually queued ${store.playback.queue.length === 1 ? 'track' : 'tracks'}`
              : sourceCopy.value.description}
          </p>
        </div>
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
        <p role="alert" class="my-2 border-l-2 border-red-500 bg-red-950/60 px-2 py-1.5 text-xs text-red-100">
          {state.error}
        </p>
      )}

      {continuationNotice.value && (
        <div class="px-3 py-2 text-xs text-slate-400" role="status">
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
        <ol class="divide-y divide-slate-800/80">
          {visibleQueue.value.map((entry, index) => {
            const title = playbackTrackTitle(entry.track)
            const song = playbackSong(entry.track)
            return (
              <li class="group py-2.5" key={entry.entryId}>
                <div class="flex min-w-0 items-start gap-2">
                  <span
                    aria-hidden="true"
                    class="playback-queue-marker mt-1.5 h-7 w-0.5 shrink-0 rounded-full"
                    title="Manually queued"
                  />
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5">
                      <TrackSourceIcon id={entry.track.id} />
                      <span class="truncate text-xs font-medium leading-5 text-slate-200" title={title}>
                        {title}
                      </span>
                    </div>
                    <TrackSubtitle track={entry.track} />
                  </div>
                  <span class="mt-1 shrink-0 font-mono text-[10px] tabular-nums text-slate-600">
                    {song && formatDuration(song)}
                  </span>
                  <details class="relative shrink-0">
                    <summary
                      class="playback-interactive grid h-7 w-7 cursor-pointer list-none place-items-center rounded text-xs tracking-widest"
                      aria-label={`Actions for ${title}`}
                      title="Queue actions"
                    >
                      ...
                    </summary>
                    <div class="mt-1 flex justify-end gap-1" aria-label={`Queue actions for ${title}`}>
                      {entry.track.state !== 'ready' && (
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
                        class={`${ACTION_CLASS} hover:text-red-300`}
                        disabled={busy.value}
                        onClick$={() => removeEntry(entry.entryId)}
                        aria-label={`Remove ${title} from the queue`}
                      >
                        {entry.track.state === 'unavailable' ? 'Skip' : 'Remove'}
                      </button>
                    </div>
                  </details>
                </div>
              </li>
            )
          })}
        </ol>
      ) : upcomingSelections.value.length ? (
        <ol class="divide-y divide-slate-800/70">
          {upcomingSelections.value.map(({ contextIndex, song: track }, index) => {
            const title = playbackTrackTitle(track)
            const song = playbackSong(track)
            return (
              <li
                class="playback-upcoming-row flex min-w-0 items-center gap-2 px-1 py-2.5"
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
                <span class="w-4 shrink-0 text-center font-mono text-[10px] tabular-nums text-slate-600">
                  {index + 1}
                </span>
                <div class="min-w-0 flex-1">
                  <span class="playback-upcoming-title block truncate text-xs leading-5 text-slate-300" title={title}>
                    {title}
                  </span>
                  <TrackSubtitle track={track} />
                </div>
                <span class="shrink-0 font-mono text-[10px] tabular-nums text-slate-600">
                  {song && formatDuration(song)}
                </span>
              </li>
            )
          })}
        </ol>
      ) : (
        <p class="py-5 text-center text-xs leading-5 text-slate-500">Choose a track to build an upcoming list.</p>
      )}

      {store.playback.queue.length > VISIBLE_QUEUE_LIMIT && (
        <p class="border-t border-slate-800 py-2 text-center text-[10px] text-slate-500">
          Showing the first {VISIBLE_QUEUE_LIMIT} of {store.playback.queue.length} queued tracks.
        </p>
      )}
    </section>
  )
})
