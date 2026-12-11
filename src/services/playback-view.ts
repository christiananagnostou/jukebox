import type { PlaybackSource, PlaybackTrackView, PlaybackViewState, QueuedSong, Song } from '~/App'
import { parseJellyfinId } from '~/jellyfin/model'
import type { PlaybackSelection, PlaybackSnapshot } from '~/services/playback-client'
import { upcomingContextIndices } from '~/utils/Songs'

import { playbackReasons } from './playback-issue'

export const PLAYBACK_ERROR_MESSAGE = playbackReasons.playback
export const PLAYBACK_PERSISTENCE_WARNING_MESSAGE = 'Playback progress may not be saved'
export const DEFAULT_VOLUME_PERCENT = 100

export interface PlaybackMetadataProjection {
  context: PlaybackTrackView[]
  current?: PlaybackTrackView
  queue: QueuedSong[]
  source?: PlaybackSource
}

export function createPlaybackViewState(): PlaybackViewState {
  return {
    canUndoQueueEdit: false,
    context: [],
    current: undefined,
    currentContextIndex: null,
    upcomingIndices: [],
    currentTime: 0,
    duration: 0,
    error: '',
    isPaused: true,
    muted: false,
    queue: [],
    repeatMode: 'off',
    shuffleEnabled: false,
    shuffleSeed: 1,
    source: undefined,
    volumePercent: DEFAULT_VOLUME_PERCENT,
  }
}

function selectionContextIndex(selection?: PlaybackSelection | null): number | null {
  if (!selection) return null
  return selection.contextIndex ?? selection.resumeContextIndex ?? null
}

function playbackMessage(snapshot: PlaybackSnapshot): string {
  if (snapshot.error) return PLAYBACK_ERROR_MESSAGE
  return snapshot.persistenceWarning ? PLAYBACK_PERSISTENCE_WARNING_MESSAGE : ''
}

export function projectPlaybackView(
  snapshot: PlaybackSnapshot,
  metadata: PlaybackMetadataProjection
): PlaybackViewState {
  return {
    canUndoQueueEdit: snapshot.canUndoQueueEdit,
    context: metadata.context,
    current: metadata.current,
    currentContextIndex: selectionContextIndex(snapshot.current),
    upcomingIndices: upcomingContextIndices(snapshot),
    currentTime: snapshot.positionMs / 1000,
    duration: snapshot.durationMs / 1000,
    error: playbackMessage(snapshot),
    isPaused: snapshot.status !== 'playing',
    muted: snapshot.muted,
    queue: metadata.queue,
    repeatMode: snapshot.repeatMode,
    shuffleEnabled: snapshot.shuffle.enabled,
    shuffleSeed: snapshot.shuffle.seed,
    source: metadata.source,
    volumePercent: snapshot.volumePercent,
  }
}

export function commitPlaybackView(target: PlaybackViewState, next: PlaybackViewState): void {
  Object.assign(target, next)
}

export function readyPlaybackTrack(song: Song): PlaybackTrackView {
  return { id: song.id, state: 'ready', song }
}

export function playbackSong(track?: PlaybackTrackView): Song | undefined {
  return track?.state === 'ready' ? track.song : undefined
}

export function playbackTrackTitle(track: PlaybackTrackView): string {
  return playbackSong(track)?.title || (parseJellyfinId(track.id) ? 'Jellyfin track' : 'Track')
}

export function playbackTrackStatus(track: PlaybackTrackView): string {
  if (track.state === 'ready') return ''
  if (track.state === 'unresolved') return 'Details load when played'
  switch (track.reason) {
    case 'signIn':
      return 'Reconnect the original Jellyfin account in Settings.'
    case 'denied':
      return 'Your Jellyfin account cannot access this track.'
    case 'unreachable':
      return parseJellyfinId(track.id) ? 'Jellyfin is unavailable. Try again.' : 'Track unavailable. Try again.'
    case 'missing':
      return 'This track is unavailable in its library.'
  }
}

export function playbackTrackOccurrences(playback: PlaybackViewState, trackId: string): Song[] {
  const occurrences = [
    playbackSong(playback.current),
    ...playback.context.map(playbackSong),
    ...playback.queue.map((entry) => playbackSong(entry.track)),
  ]
  return [...new Set(occurrences.filter((song): song is Song => song?.id === trackId))]
}

export function isPlayingPlaylistEntry(
  playback: PlaybackViewState,
  playlistId: string,
  entryId: string,
  trackId: string
) {
  if (!trackId || playback.current?.id !== trackId) return false
  const entries = playback.source?.playlistEntries
  return (
    !entries ||
    entries.playlistId !== playlistId ||
    (playback.currentContextIndex !== null && entries.ids[playback.currentContextIndex] === entryId)
  )
}
