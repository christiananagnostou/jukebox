import { $, noSerialize, useSignal, useVisibleTask$, type NoSerialize, type QRL } from '@builder.io/qwik'

import type { PlaybackPreparation, PlaybackSource, Song, Store } from '~/App'
import { parseJellyfinId } from '~/jellyfin/model'
import { BrowserAudioTransport, type AudioTransport } from '~/services/audio-transport'
import { CatalogOrderChanged, readCatalogContinuation, type CatalogContinuation } from '~/services/catalog-continuation'
import { bindCompanionAudio, preflightAudio, type CompanionAudio } from '~/services/companion-audio'
import {
  EQUALIZER_STORAGE_KEY,
  equalizerPreset,
  type DesktopEqualizer,
  type EqualizerPreset,
} from '~/services/desktop-equalizer'
import { jellyfinHealth, subscribeJellyfinSession } from '~/services/jellyfin'
import { bindPlaybackMediaActions, syncPlaybackMediaSession } from '~/services/media-session'
import { authorizePlaybackSource, remotePlaybackFailure } from '~/services/media-source'
import { invoke } from '~/services/native-command'
import {
  NativePlaybackBridge,
  type PlaybackBridge,
  type PlaybackCommand,
  type PlaybackSelection,
  type PlaybackSnapshot,
} from '~/services/playback-client'
import { bindPlaybackDevices, sendPhoneCommand, type DeviceOutput } from '~/services/playback-devices'
import { healthFailure, metadataFailure, PlaybackFailure, type PlaybackReason } from '~/services/playback-issue'
import { PlaybackMetadata, REMOTE_PLAYBACK_BATCH_SIZE } from '~/services/playback-metadata'
import {
  VISIBLE_QUEUE_LIMIT,
  PLAYBACK_ERROR_MESSAGE,
  playbackSong,
  projectPlaybackView,
} from '~/services/playback-view'
import { upcomingContextIndices } from '~/utils/Songs'

export { PLAYBACK_ERROR_MESSAGE, PLAYBACK_PERSISTENCE_WARNING_MESSAGE } from '~/services/playback-view'

const POSITION_OBSERVATION_INTERVAL_MS = 250
const CONTEXT_LOOKAHEAD_TRACKS = 8
const REMOTE_END_TOLERANCE_SECONDS = 1
const REMOTE_RECOVERY_TIMEOUT_MS = 8_000
const SEEK_ERROR_MESSAGE = 'Could not seek in this Jellyfin track. Try again.'
let queueSequence = 0
let remoteStreamSequence = 0

type PlaybackClientEvent =
  | 'activation_requested'
  | 'controller_unavailable'
  | 'initialization_failed'
  | 'initializing'
  | 'media_play_failed'
  | 'ready'
  | 'source_authorization_failed'

type PlaybackStore = Pick<Store, 'playback'> & {
  readonly output?: DeviceOutput
  readonly activeView?: Store['playback']
}
type QueueIdFactory = () => string
type SourceResolver = (song: Song) => Promise<string>
interface PlaybackInput {
  continuation?: CatalogContinuation
  index: number
  song: Song
  songs: Song[]
  source?: PlaybackSource
  trackIds: string[]
}

interface PreparedPlayback extends PlaybackInput {
  remoteGeneration: number
  url: string
}

interface LoadedMedia {
  id: string
  url: string
  audio?: Song['jellyfinAudio']
  origin?: number
  streamId?: string
}

type TransitionCommand =
  | PlaybackCommand
  | {
      type: 'recoverRemote'
      position: number
      duration: number
    }

interface ScheduledTransition {
  command: TransitionCommand
  signal: AbortSignal
  selection?: PreparedPlayback
  reject(error: unknown): void
  resolve(): void
}

interface RunningTransition {
  state: 'running'
  completion: Promise<void>
  command: TransitionCommand['type']
  queued: ScheduledTransition | undefined
}

type TransitionState = { state: 'idle' } | RunningTransition

type ContinuationRead =
  | { kind: 'ready'; page: Awaited<ReturnType<typeof readCatalogContinuation>> }
  | { kind: 'failed'; state: 'retry' | 'changed'; message: string }

type PlaybackContinuation = {
  epoch: number
  authorizedGeneration: number
  plan: CatalogContinuation
  state: { kind: 'idle' } | { kind: 'reading'; result: Promise<ContinuationRead> }
}

export interface PlaybackController {
  transfer(action: CompanionAudio, signal: AbortSignal): Promise<number>
  clearUpcoming(): Promise<void>
  clearPlayback(): Promise<void>
  dispose(): void
  enqueueSong(song: Song | Song[]): Promise<void>
  handleEnded(): Promise<void>
  handleMediaError(): Promise<void>
  mediaPosition(position: number): number | undefined
  initialize(): Promise<void>
  isCommittedMedia(): boolean
  moveQueuedSong(entryId: string, beforeEntryId?: string | null): Promise<void>
  nextSong(): Promise<void>
  observePosition(): Promise<void>
  pauseSong(): Promise<void>
  playSelection(prepare: PlaybackPreparation): Promise<void>
  playContextTrack(index: number): Promise<void>
  playSong(song: Song, index: number, source?: PlaybackSource): Promise<void>
  playTracks(songs: Song[], index: number, source?: PlaybackSource): Promise<void>
  prevSong(): Promise<void>
  resumeSong(): Promise<void>
  retryPlayback(): Promise<void>
  removeQueuedSong(entryId: string): Promise<void>
  refreshVisibleMetadata(): void
  invalidateRemoteMetadata(expired?: boolean): void
  loadQueueThrough(index: number): Promise<void>
  retryTrackMetadata(id: string): Promise<void>
  seekSong(positionSeconds: number): Promise<void>
  setMuted(muted: boolean): Promise<void>
  setRepeatMode(repeatMode: PlaybackSnapshot['repeatMode']): Promise<void>
  setShuffleEnabled(enabled: boolean): Promise<void>
  setVolumePercent(volumePercent: number, mode?: 'preview' | 'flush'): Promise<void>
  undoQueueEdit(): Promise<void>
}

async function waitForIntent<Result>(work: Promise<Result>, signal: AbortSignal): Promise<Result | undefined> {
  let interrupt = () => {}
  const aborted = new Promise<undefined>((resolve) => {
    interrupt = () => resolve(undefined)
    if (signal.aborted) interrupt()
    else signal.addEventListener('abort', interrupt, { once: true })
  })
  try {
    return await Promise.race([work, aborted])
  } finally {
    signal.removeEventListener('abort', interrupt)
  }
}

// A slow transcode is allowed to start while the authenticated server still answers.
async function waitForJellyfinLoad<T>(
  work: Promise<T>,
  signal: AbortSignal,
  timeoutMs = 15_000
): Promise<T | undefined> {
  let probe: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    probe = setTimeout(async () => {
      const reason = healthFailure(await jellyfinHealth.check(true))
      if (reason) reject(new PlaybackFailure(reason))
    }, 750)
    deadline = setTimeout(() => reject(new PlaybackFailure('timeout')), timeoutMs)
  })
  try {
    return await waitForIntent(Promise.race([work, timeout]), signal)
  } finally {
    clearTimeout(probe)
    clearTimeout(deadline)
  }
}

function snapshotTrackIds(snapshot: PlaybackSnapshot): Set<string> {
  return new Set([
    ...snapshot.context.trackIds,
    ...snapshot.queue.map((entry) => entry.trackId),
    ...snapshot.history.map((entry) => entry.trackId),
    ...(snapshot.current ? [snapshot.current.trackId] : []),
  ])
}

function defaultQueueId(): string {
  queueSequence += 1
  return `queue-${Date.now().toString(36)}-${queueSequence.toString(36)}`
}

function milliseconds(seconds: number): number {
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0
}

// Jellyfin's final five seconds are served by the proxy as seekable audio.
function jellyfinTailStart(durationSeconds: number): number {
  return Math.max(0, durationSeconds - 5)
}

class ReportedPlaybackFailure extends Error {
  constructor(cause?: unknown) {
    super(PLAYBACK_ERROR_MESSAGE, { cause })
  }
}

// The player owns failures for a specific track. Pages still handle failures
// preparing a collection, including a playlist that changed before selection.
function propagatePreparationError(error: unknown): void {
  if (!(error instanceof ReportedPlaybackFailure)) throw error
}

function recordPlaybackFailure(store: PlaybackStore): void {
  store.playback.error = PLAYBACK_ERROR_MESSAGE
  store.playback.isPaused = true
}

function recordPlaybackClientEvent(event: PlaybackClientEvent): void {
  void invoke('record_playback_client_event', { event }).catch(() => undefined)
}

export function createPlaybackController(
  store: PlaybackStore,
  transport: AudioTransport,
  resolveSource: SourceResolver,
  bridge: PlaybackBridge,
  {
    createQueueId = defaultQueueId,
    metadata = new PlaybackMetadata(),
    readContinuation = readCatalogContinuation,
  }: {
    createQueueId?: QueueIdFactory
    metadata?: PlaybackMetadata
    readContinuation?: typeof readCatalogContinuation
  } = {}
): PlaybackController {
  const initialContext = store.playback.context
  metadata.remember(initialContext.flatMap((track) => playbackSong(track) ?? []))
  let projectedContext = initialContext
  let projectedQueue: PlaybackStore['playback']['queue'] = []
  let remoteGeneration = 0
  let continuation: PlaybackContinuation | undefined
  const pendingQueueTracks = new Map<string, string>()
  let undoTrackIds = new Set<string>()
  let mirroredSnapshot: PlaybackSnapshot | undefined
  let volumeIntent: { volumePercent: number; muted: boolean; preview: boolean } | undefined
  const applyVolume = ({ volumePercent, muted }: Pick<PlaybackSnapshot, 'volumePercent' | 'muted'>) => {
    store.playback.volumePercent = volumePercent
    store.playback.muted = transport.muted = muted
    transport.volume = volumePercent / 100
  }
  let disposed = false
  let transition: TransitionState = { state: 'idle' }
  let intent: AbortController | undefined
  let loadedMedia: LoadedMedia | undefined
  let seekRequest = 0
  let attemptedRecovery = false

  let failedCommand: PlaybackCommand['type'] | undefined
  let retryFailed: (() => Promise<void>) | undefined
  const clearIssue = () => {
    failedCommand = undefined
    retryFailed = undefined
    store.playback.issue = undefined
  }
  const failTrack = (id: string, reason: PlaybackReason, retry: () => Promise<void>, title?: string) => {
    failedCommand = undefined
    retryFailed = retry
    store.playback.issue = { trackId: id, reason, title: title || playbackSong(metadata.get(id))?.title }
  }

  const loadMedia = (media: LoadedMedia, position = 0, forceOffset = false) => {
    const duration = (media.audio?.durationMs ?? 0) / 1000
    const origin =
      duration > 0 && (forceOffset || (media.audio?.transcodes && position > 0))
        ? Math.max(0, Math.min(position, jellyfinTailStart(duration)))
        : undefined
    let streamId: string | undefined
    let url = media.url
    if (parseJellyfinId(media.id)) {
      const stream = new URL(media.url)
      remoteStreamSequence += 1
      streamId = `${Date.now().toString(36)}-${remoteStreamSequence.toString(36)}`
      stream.searchParams.set('streamId', streamId)
      if (origin !== undefined) stream.searchParams.set('startMs', String(milliseconds(origin)))
      url = stream.href
    }
    loadedMedia = { ...media, origin, streamId }
    transport.load(url, media.id, { duration, origin })
    transport.currentTime = position
  }

  const clearMedia = () => {
    transport.clear()
    loadedMedia = undefined
  }

  const isCommittedMedia = () =>
    transition.state === 'idle' &&
    Boolean(transport.loadedSongId && transport.loadedSongId === store.playback.current?.id)

  const playMedia = async (signal: AbortSignal, timeoutMs?: number): Promise<boolean> => {
    if (signal.aborted) return false
    const streamId = loadedMedia?.streamId
    let active = true
    const interrupt = () => transport.pause()
    signal.addEventListener('abort', interrupt, { once: true })
    try {
      const playback = transport.play().then(() => true)
      if (!streamId) return (await waitForIntent(playback, signal)) ?? false
      const checked = playback.catch(async (error) => {
        if (!active || signal.aborted) throw error
        const reason = await remotePlaybackFailure(streamId)
        throw reason ? new PlaybackFailure(reason) : error
      })
      return (await waitForJellyfinLoad(checked, signal, timeoutMs)) ?? false
    } catch (error) {
      if (!signal.aborted) interrupt()
      throw error
    } finally {
      active = false
      signal.removeEventListener('abort', interrupt)
    }
  }

  const resolveSelectedTrack = async (
    selection: Pick<PlaybackSelection, 'trackId'> | null | undefined,
    signal: AbortSignal
  ): Promise<{ song: Song; reason?: never } | { song?: never; reason: PlaybackReason }> => {
    if (!selection || signal.aborted) return { reason: 'playback' }
    const id = selection.trackId
    if (metadata.get(id).state !== 'ready') {
      const read = metadata.resolve([id], true)
      try {
        if (parseJellyfinId(id)) await waitForJellyfinLoad(read, signal)
        else await waitForIntent(read, signal)
      } catch (error) {
        return { reason: error instanceof PlaybackFailure ? error.reason : 'playback' }
      }
    }
    const track = metadata.get(id)
    return track.state === 'ready' ? { song: track.song } : { reason: metadataFailure(track) }
  }

  const projectMetadata = (snapshot: PlaybackSnapshot) => {
    const ids = snapshot.context.trackIds
    if (snapshot.revision === 0 && !ids.length) {
      projectedContext = initialContext
    } else if (
      ids.length !== projectedContext.length ||
      ids.some((id, index) => metadata.get(id) !== projectedContext[index])
    ) {
      projectedContext = ids.map((id) => metadata.get(id))
    }
    if (
      snapshot.queue.length !== projectedQueue.length ||
      snapshot.queue.some(({ entryId, trackId }, index) => {
        const previous = projectedQueue[index]
        return previous?.entryId !== entryId || previous.track !== metadata.get(trackId)
      })
    ) {
      projectedQueue = snapshot.queue.map(({ entryId, trackId }) => ({ entryId, track: metadata.get(trackId) }))
    }
    return {
      context: projectedContext,
      current: snapshot.current ? metadata.get(snapshot.current.trackId) : undefined,
      queue: projectedQueue,
    }
  }

  const refreshMetadataView = () => {
    if (!disposed && mirroredSnapshot) Object.assign(store.playback, projectMetadata(mirroredSnapshot))
  }

  const refreshVisibleMetadata = () => {
    const snapshot = mirroredSnapshot
    if (!snapshot || disposed) return
    const visible = new Set([
      ...(snapshot.current ? [snapshot.current.trackId] : []),
      ...snapshot.queue.slice(0, REMOTE_PLAYBACK_BATCH_SIZE).map((entry) => entry.trackId),
      ...store.playback.upcomingIndices.map((index) => snapshot.context.trackIds[index]),
    ])
    const remote = [...visible].filter((id) => parseJellyfinId(id)).slice(0, REMOTE_PLAYBACK_BATCH_SIZE)
    const local = [...visible].filter((id) => !parseJellyfinId(id))
    if (local.length) void metadata.resolve(local).then(refreshMetadataView)
    if (remote.length) void metadata.resolve(remote).then(refreshMetadataView)
  }

  const mirrorSnapshot = (snapshot: PlaybackSnapshot, selection?: PreparedPlayback): void => {
    if (disposed || (mirroredSnapshot && snapshot.revision < mirroredSnapshot.revision)) return
    mirroredSnapshot = snapshot
    if (selection) {
      metadata.remember(
        selection.remoteGeneration === remoteGeneration
          ? selection.songs
          : selection.songs.filter((song) => !parseJellyfinId(song.id))
      )
    }
    const projection = projectMetadata(snapshot)
    const source = selection ? selection.source : store.playback.source
    const current = playbackSong(projection.current)
    const playback = projectPlaybackView(snapshot, { ...projection, source })
    if (
      current &&
      transport.loadedSongId === current.id &&
      Number.isFinite(transport.duration) &&
      transport.duration > 0
    ) {
      playback.duration = transport.duration
    } else if (current?.jellyfinAudio?.durationMs && !playback.duration) {
      playback.duration = current.jellyfinAudio.durationMs / 1000
    }
    Object.assign(store.playback, playback)
    applyVolume(volumeIntent ?? snapshot)

    const retained = snapshotTrackIds(snapshot)
    if (projection.context === initialContext) for (const track of initialContext) retained.add(track.id)
    if (snapshot.canUndoQueueEdit) {
      for (const trackId of undoTrackIds) retained.add(trackId)
    } else {
      undoTrackIds.clear()
    }
    for (const trackId of pendingQueueTracks.values()) retained.add(trackId)
    metadata.retain(retained)
  }

  const playPreparedTransition = async (
    snapshot: PlaybackSnapshot,
    signal: AbortSignal,
    command: PlaybackCommand,
    selection?: PreparedPlayback
  ): Promise<void> => {
    const previousMedia = loadedMedia
    const previousPosition = transport.currentTime
    let mediaChanged = false

    const id = snapshot.current?.trackId
    const report = (reason: PlaybackReason) => {
      if (!id || signal.aborted) return
      failTrack(
        id,
        reason,
        () => (selection ? startSelection(() => selection) : playByTransport(command)),
        selection?.song.title
      )
      if (!selection) failedCommand = command.type
    }

    const rollback = async (code?: 'decoder' | 'unavailable') => {
      if (!snapshot.transitionPending) {
        if (mediaChanged) clearMedia()
        else transport.pause()
        mirrorSnapshot(await bridge.dispatch({ type: 'reportError', code: code ?? 'decoder', recoverable: true }))
        return
      }
      const restored = await bridge.dispatch(
        code ? { type: 'rejectTransition', code, recoverable: true } : { type: 'cancelTransition' }
      )
      if (mediaChanged) {
        if (previousMedia) {
          const position = code ? restored.positionMs / 1000 : previousPosition
          if (loadedMedia !== previousMedia) loadMedia(previousMedia, position, previousMedia.origin !== undefined)
          else transport.currentTime = position
          if (restored.status === 'playing') void transport.play().catch(() => undefined)
        } else clearMedia()
      }
      if (restored.status !== 'playing') transport.pause()
      mirrorSnapshot(restored)
    }

    const resolved =
      selection && selection.song.id === snapshot.current?.trackId
        ? { song: selection.song }
        : await resolveSelectedTrack(snapshot.current, signal)
    const { song } = resolved
    if (selection && selection.remoteGeneration !== remoteGeneration && parseJellyfinId(selection.song.id)) {
      await rollback()
      return
    }
    if (signal.aborted) {
      await rollback()
      return
    }
    if (!song) {
      await rollback('unavailable')
      if (id) report(resolved.reason ?? 'playback')
      throw new ReportedPlaybackFailure()
    }

    let source: string | undefined
    try {
      if (command.type === 'receiveTransfer' || transport.loadedSongId !== song.id) {
        source = selection?.url ?? (await waitForIntent(resolveSource(song), signal))
      }
    } catch (error) {
      if (signal.aborted) {
        await rollback()
        return
      }
      recordPlaybackClientEvent('source_authorization_failed')
      await rollback('unavailable')
      report(error instanceof PlaybackFailure ? error.reason : 'playback')
      throw new ReportedPlaybackFailure()
    }

    if (signal.aborted) {
      await rollback()
      return
    }

    try {
      mediaChanged = true
      const position = snapshot.positionMs / 1000
      if (source !== undefined) {
        loadMedia(
          { url: source, id: song.id, audio: song.jellyfinAudio },
          position,
          command.type === 'receiveTransfer' && position > 0
        )
      } else if (
        loadedMedia &&
        ((loadedMedia.origin !== undefined && position < loadedMedia.origin) ||
          (loadedMedia.audio?.transcodes && position === 0))
      ) {
        loadMedia(loadedMedia, position)
      } else {
        transport.currentTime = position
      }
      const holding = command.type === 'receiveTransfer' && command.paused
      if (holding) transport.pause()
      if ((holding || (await playMedia(signal))) && !signal.aborted) {
        const committed = await bridge.dispatch(
          snapshot.transitionPending ? { type: 'commitTransition' } : { type: 'play' }
        )
        clearIssue()
        mirrorSnapshot(committed, selection)
        attemptedRecovery = false
        return
      }
    } catch (error) {
      if (!signal.aborted) {
        recordPlaybackClientEvent('media_play_failed')
        await rollback('decoder').catch(() => recordPlaybackFailure(store))
        report(error instanceof PlaybackFailure ? error.reason : 'playback')
        throw new ReportedPlaybackFailure(error)
      }
    }
    await rollback()
  }

  const prepareContinuation = (active: PlaybackContinuation, length: number) => {
    if (active.state.kind === 'reading') return active.state.result
    const result: Promise<ContinuationRead> = readContinuation(active.plan, length)
      .then((page): ContinuationRead => ({ kind: 'ready', page }))
      .catch((error: unknown): ContinuationRead => ({
        kind: 'failed',
        state: error instanceof CatalogOrderChanged ? 'changed' : 'retry',
        message: error instanceof CatalogOrderChanged ? error.message : 'Could not load the next songs.',
      }))
    active.state = { kind: 'reading', result }
    return result
  }

  const continuationAuthorized = (active: PlaybackContinuation) =>
    active.plan.order.kind === 'local' || active.authorizedGeneration === remoteGeneration

  const warmContinuation = () => {
    const active = continuation
    const context = mirroredSnapshot?.context
    if (!active || !context || active.epoch !== context.epoch || !continuationAuthorized(active)) return
    if (context.cursor != null && context.order.length - context.cursor <= CONTEXT_LOOKAHEAD_TRACKS) {
      void prepareContinuation(active, context.trackIds.length)
    }
  }

  const extendBeforeAdvance = async (command: 'next' | 'ended', signal: AbortSignal): Promise<boolean> => {
    const active = continuation
    const snapshot = mirroredSnapshot
    if (
      !active ||
      !snapshot ||
      active.epoch !== snapshot.context.epoch ||
      !snapshot.current ||
      snapshot.queue.length ||
      snapshot.context.cursor !== snapshot.context.order.length - 1 ||
      (command === 'ended' && snapshot.repeatMode === 'one')
    )
      return true

    const length = snapshot.context.trackIds.length
    let result = continuationAuthorized(active)
      ? await waitForIntent(prepareContinuation(active, length), signal)
      : undefined
    if (signal.aborted || continuation !== active) return false
    if (!continuationAuthorized(active)) {
      result = {
        kind: 'failed',
        state: 'changed',
        message: 'This playback order belongs to a previous Jellyfin session. Select a song to start again.',
      }
    }
    if (!result) return false

    const announce = (continuationNotice: NonNullable<PlaybackSource['continuationNotice']> | undefined) => {
      if (store.playback.source) store.playback.source = { ...store.playback.source, continuationNotice }
    }
    const fail = async (state: 'retry' | 'changed', message: string) => {
      active.state = { kind: 'idle' }
      if (command === 'ended') {
        transport.pause()
        mirrorSnapshot(await bridge.dispatch({ type: 'pause' }))
      }
      announce({ state, message })
      return false
    }
    if (result.kind === 'failed') return fail(result.state, result.message)
    if (result.page.state === 'finished') {
      continuation = undefined
      if (result.page.reason === 'limit') announce({ state: 'limit' })
      return true
    }

    const { songs, next } = result.page
    try {
      const extended = await bridge.dispatch({
        type: 'extendContext',
        contextEpoch: active.epoch,
        expectedLength: length,
        trackIds: songs.map((song) => song.id),
      })
      if (continuationAuthorized(active)) metadata.remember(songs)
      mirrorSnapshot(extended)
      continuation =
        next && !disposed && continuation === active ? { ...active, plan: next, state: { kind: 'idle' } } : undefined
      if (store.playback.source?.continuationNotice) announce(undefined)
      return !signal.aborted
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      if (code === 'stale_context') return false
      return code === 'invalid_command'
        ? fail('changed', new CatalogOrderChanged().message)
        : fail('retry', 'Could not load the next songs.')
    }
  }

  const seekLoadedMedia = async (seconds: number, playing: boolean, signal: AbortSignal): Promise<boolean> => {
    const previous = loadedMedia
    if (!previous) return true
    const duration = (previous.audio?.durationMs ?? 0) / 1000
    const supportsRanges =
      previous.origin === undefined ? !previous.audio?.transcodes : previous.origin === jellyfinTailStart(duration)
    // WebKit can report a seekable range for progressive MP3 before it can seek into it.
    if (!duration || (supportsRanges && transport.canSeekTo?.(seconds) !== false)) {
      transport.currentTime = seconds
      return true
    }
    const previousPosition = transport.currentTime
    loadMedia(previous, seconds, true)
    const requested = loadedMedia
    try {
      if (playing) {
        if (await playMedia(signal)) return true
      } else {
        await waitForJellyfinLoad(transport.waitForMetadata?.(signal) ?? Promise.resolve(), signal)
        if (!signal.aborted) return true
      }
    } catch (error) {
      if (signal.aborted) return false
      const reason = error instanceof PlaybackFailure ? error.reason : await remotePlaybackFailure(requested?.streamId)
      if (signal.aborted || disposed || loadedMedia !== requested) return false
      if (reason) {
        clearMedia()
        await bridge.observePosition(previous.id, milliseconds(previousPosition), milliseconds(duration), true)
        mirrorSnapshot(await bridge.dispatch({ type: 'reportError', code: 'unavailable', recoverable: true }))
        if (!signal.aborted) failTrack(previous.id, reason, () => playByTransport({ type: 'play' }))
        return false
      }
      store.playback.error = SEEK_ERROR_MESSAGE
    }
    if (!disposed && !signal.aborted && loadedMedia === requested) {
      loadMedia(previous, previousPosition, previous.origin !== undefined)
      if (playing) void transport.play().catch(() => recordPlaybackFailure(store))
    }
    return false
  }

  const recoverRemoteMedia = async (media: LoadedMedia, position: number, duration: number, signal: AbortSignal) => {
    let resumed = false
    let reason: PlaybackReason = 'interrupted'
    if (!attemptedRecovery) {
      attemptedRecovery = true
      try {
        loadMedia(media, position, true)
        resumed = await playMedia(signal, REMOTE_RECOVERY_TIMEOUT_MS)
      } catch (error) {
        if (error instanceof PlaybackFailure) reason = error.reason
      }
    }
    if (signal.aborted) {
      clearMedia()
      return
    }
    if (!resumed) clearMedia()
    try {
      const observed = await bridge.observePosition(media.id, milliseconds(position), milliseconds(duration), true)
      if (signal.aborted) return
      store.playback.currentTime = observed.positionMs / 1000
      if (resumed) {
        store.playback.isPaused = false
        return
      }
      mirrorSnapshot(await bridge.dispatch({ type: 'reportError', code: 'decoder', recoverable: true }))
      if (!signal.aborted) failTrack(media.id, reason, () => playByTransport({ type: 'play' }))
    } catch {
      if (!signal.aborted) {
        clearMedia()
        recordPlaybackFailure(store)
      }
    }
  }

  const executeTransition = async ({ command, selection, signal }: ScheduledTransition): Promise<void> => {
    if (signal.aborted) return
    if (command.type === 'recoverRemote') {
      const media = loadedMedia
      if (media && media.id === mirroredSnapshot?.current?.trackId) {
        await recoverRemoteMedia(media, command.position, command.duration, signal)
      }
      return
    }
    if (command.type === 'seek') {
      const track = mirroredSnapshot?.current
      const duration =
        transport.loadedSongId === track?.trackId && Number.isFinite(transport.duration) && transport.duration > 0
          ? transport.duration
          : store.playback.duration
      if (!track || duration <= 0 || !Number.isFinite(duration)) return
      const seconds = Math.min(command.positionMs / 1000, duration)
      const moved = await seekLoadedMedia(seconds, mirroredSnapshot?.status === 'playing', signal)
      if (moved && !signal.aborted) {
        const position = loadedMedia?.origin !== undefined ? transport.currentTime : seconds
        const observed = await bridge.observePosition(
          track.trackId,
          milliseconds(position),
          milliseconds(duration),
          true
        )
        if (!signal.aborted) {
          store.playback.currentTime = observed.positionMs / 1000
          attemptedRecovery = false
          if (store.playback.error === SEEK_ERROR_MESSAGE) store.playback.error = ''
        }
      }
      return
    }
    if (command.type === 'play') {
      await resumeCurrent(signal)
      return
    }
    if (
      continuation &&
      (command.type === 'next' || command.type === 'ended') &&
      !(await extendBeforeAdvance(command.type, signal))
    )
      return
    if (signal.aborted) return
    const snapshot = await bridge.dispatch(command)
    if (
      snapshot.transitionPending ||
      (snapshot.current && (command.type === 'next' || command.type === 'ended' || command.type === 'replaceContext'))
    ) {
      await playPreparedTransition(snapshot, signal, command, selection)
    } else {
      mirrorSnapshot(snapshot)
      if (!snapshot.current) transport.pause()
      else if (command.type === 'previous') {
        await seekLoadedMedia(snapshot.positionMs / 1000, snapshot.status === 'playing', signal)
      }
    }
    if (
      (command.type === 'replaceContext' || command.type === 'receiveTransfer') &&
      snapshot.context.epoch &&
      mirroredSnapshot?.context.epoch === snapshot.context.epoch
    ) {
      continuation = selection?.continuation
        ? {
            epoch: snapshot.context.epoch,
            authorizedGeneration: selection.remoteGeneration,
            plan: selection.continuation,
            state: { kind: 'idle' },
          }
        : undefined
    }
    warmContinuation()
    if (
      command.type === 'next' ||
      command.type === 'ended' ||
      (selection && selection.songs.length < selection.trackIds.length)
    ) {
      refreshVisibleMetadata()
    }
  }

  const drainTransitions = async (initial: ScheduledTransition, running: RunningTransition): Promise<void> => {
    let request: ScheduledTransition | undefined = initial
    while (request) {
      running.command = request.command.type
      try {
        await executeTransition(request)
        request.resolve()
      } catch (error) {
        request.reject(error)
      }
      request = running.queued
      running.queued = undefined
    }
    transition = { state: 'idle' }
  }

  const runTransition = (
    command: TransitionCommand,
    signal: AbortSignal,
    selection?: PreparedPlayback
  ): Promise<void> => {
    return new Promise((resolve, reject) => {
      const request: ScheduledTransition = { command, selection, signal, reject, resolve }
      if (transition.state === 'running') {
        transition.queued?.resolve()
        transition.queued = request
      } else {
        const running: RunningTransition = {
          state: 'running',
          completion: Promise.resolve().then(() => drainTransitions(request, running)),
          command: command.type,
          queued: undefined,
        }
        transition = running
      }
    })
  }

  const waitForTransition = async (): Promise<void> => {
    while (transition.state === 'running') await transition.completion
  }

  const dispatchQueueEdit = async (command: PlaybackCommand): Promise<void> => {
    const previousQueue = mirroredSnapshot?.queue ?? []
    const snapshot = await bridge.dispatch(command)
    if (
      (failedCommand === 'next' || failedCommand === 'ended') &&
      snapshot.queue[0]?.entryId !== previousQueue[0]?.entryId
    )
      clearIssue()
    if (
      snapshot.queue.length !== previousQueue.length ||
      snapshot.queue.some((entry, index) => entry.entryId !== previousQueue[index]?.entryId)
    ) {
      undoTrackIds = new Set(previousQueue.map((entry) => entry.trackId))
    }
    mirrorSnapshot(snapshot)
    refreshVisibleMetadata()
  }

  const initialize = async () => {
    let snapshot = await bridge.getSnapshot()
    if (snapshot.transitionPending) {
      snapshot = await bridge.dispatch({ type: 'rejectTransition', code: 'unknown', recoverable: true })
    }
    const { cursor, order, trackIds } = snapshot.context
    const window = [
      ...(cursor != null && cursor > 0 ? [trackIds[order[cursor - 1]]] : []),
      ...(snapshot.current ? [snapshot.current.trackId] : []),
      ...upcomingContextIndices(snapshot).map((i) => trackIds[i]),
      ...snapshot.queue.slice(0, REMOTE_PLAYBACK_BATCH_SIZE).map((entry) => entry.trackId),
    ]
    await metadata.resolve(window.filter((id) => !parseJellyfinId(id)))
    mirrorSnapshot(snapshot)
    refreshVisibleMetadata()
  }

  const withIntent = async (operation: (signal: AbortSignal) => Promise<void>) => {
    intent?.abort()
    const request = new AbortController()
    intent = request
    try {
      await operation(request.signal)
    } catch (error) {
      if (!request.signal.aborted) throw error
    } finally {
      if (intent === request) intent = undefined
    }
  }

  const selectedOutput = () => store.output?.selected ?? null

  const startSelection = (
    prepare: (signal: AbortSignal) => PlaybackInput | undefined | Promise<PlaybackInput | undefined>
  ) =>
    withIntent(async (signal) => {
      clearIssue()
      const generation = remoteGeneration
      const output = selectedOutput()
      const selection = await prepare(signal)
      if (!selection || signal.aborted || output !== selectedOutput()) return
      if (output) {
        const trackIds = selection.trackIds.slice(selection.index)
        const boundary = trackIds.findIndex((id) => !parseJellyfinId(id))
        if (boundary === 0) {
          if (store.activeView) store.activeView.error = 'Choose this computer to play local tracks.'
          return
        }
        return sendPhoneCommand(store, {
          action: 'playItems',
          trackIds: boundary < 0 ? trackIds : trackIds.slice(0, boundary),
        })
      }
      const { song } = selection
      const lostAuthorization = () => generation !== remoteGeneration && Boolean(parseJellyfinId(song.id))
      if (lostAuthorization()) return
      let url: string | undefined
      try {
        url = loadedMedia?.id === song.id ? loadedMedia.url : await waitForIntent(resolveSource(song), signal)
        if (!url && !signal.aborted) throw new PlaybackFailure('playback')
      } catch (error) {
        if (signal.aborted || output !== selectedOutput()) return
        recordPlaybackClientEvent('source_authorization_failed')
        failTrack(
          song.id,
          error instanceof PlaybackFailure ? error.reason : 'playback',
          () => startSelection(() => selection),
          song.title
        )
        throw new ReportedPlaybackFailure(error)
      }
      if (signal.aborted || !url || lostAuthorization() || output !== selectedOutput()) return
      await runTransition(
        {
          type: 'replaceContext',
          autoplay: true,
          startIndex: selection.index,
          trackIds: selection.trackIds,
        },
        signal,
        { ...selection, remoteGeneration: generation, url }
      )
    })

  const playSelection = (prepare: PlaybackPreparation) =>
    startSelection(async (signal) => {
      const selection = await prepare(signal)
      if (!selection) return
      if ('trackIds' in selection) {
        if (selection.trackIds[selection.index] !== selection.song.id) return
        return { ...selection, songs: [selection.song] }
      }
      const song = selection.songs[selection.index]
      if (!song) return
      const songs = [...selection.songs]
      return { ...selection, song, songs, trackIds: songs.map((track) => track.id) }
    })

  const playTracks = (songs: Song[], index: number, source?: PlaybackSource) =>
    playSelection(() => ({ index, songs, source }))

  const playSong = (song: Song, index: number, source?: PlaybackSource) =>
    startSelection(() => {
      const context = (store.activeView ?? store.playback).context
      if (context[index]?.id !== song.id) return { song, songs: [song], index: 0, trackIds: [song.id], source }
      const existingPlan = continuation && continuationAuthorized(continuation) ? continuation.plan : undefined
      return {
        song,
        songs: [song],
        index,
        trackIds: context.map((track) => track.id),
        source,
        continuation: existingPlan,
      }
    })

  const playContextTrack = (index: number) =>
    startSelection(async (signal) => {
      const context = (store.activeView ?? store.playback).context
      const track = context[index]
      if (!track) return undefined
      const source = store.playback.source
      const resolved =
        track.state === 'ready' ? { song: track.song } : await resolveSelectedTrack({ trackId: track.id }, signal)
      const { song } = resolved
      if (!song && !signal.aborted) {
        refreshMetadataView()
        failTrack(track.id, resolved.reason ?? 'playback', () => playContextTrack(index))
        throw new ReportedPlaybackFailure()
      }
      const existingPlan = continuation && continuationAuthorized(continuation) ? continuation.plan : undefined
      return song
        ? { song, songs: [song], index, trackIds: context.map((item) => item.id), source, continuation: existingPlan }
        : undefined
    })

  const resumeCurrent = async (signal: AbortSignal) => {
    const selection = mirroredSnapshot?.current
    const resolved = selection
      ? await resolveSelectedTrack(selection, signal)
      : { song: playbackSong(store.playback.current), reason: 'playback' as const }
    const current = resolved.song
    if (signal.aborted) return
    if (selection && !current) {
      mirrorSnapshot(await bridge.dispatch({ type: 'reportError', code: 'unavailable', recoverable: true }))
      if (!signal.aborted)
        failTrack(selection.trackId, resolved.reason ?? 'playback', () => playByTransport({ type: 'play' }))
      throw new ReportedPlaybackFailure()
    }
    if (current && transport.loadedSongId !== current.id) {
      try {
        const url = await waitForIntent(resolveSource(current), signal)
        if (signal.aborted || !url) return
        loadMedia({ url, id: current.id, audio: current.jellyfinAudio }, store.playback.currentTime)
      } catch (error) {
        if (signal.aborted) return
        recordPlaybackClientEvent('source_authorization_failed')
        try {
          mirrorSnapshot(await bridge.dispatch({ type: 'reportError', code: 'unavailable', recoverable: true }))
        } catch {
          recordPlaybackFailure(store)
        }
        if (!signal.aborted)
          failTrack(current.id, error instanceof PlaybackFailure ? error.reason : 'playback', () =>
            playByTransport({ type: 'play' })
          )
        throw new ReportedPlaybackFailure()
      }
    }
    try {
      if (current && (await playMedia(signal))) {
        clearIssue()
        mirrorSnapshot(await bridge.dispatch({ type: 'play' }))
        attemptedRecovery = false
      }
    } catch (error) {
      if (signal.aborted) return
      clearMedia()
      try {
        mirrorSnapshot(await bridge.dispatch({ type: 'reportError', code: 'decoder', recoverable: true }))
      } catch {
        recordPlaybackFailure(store)
      }
      if (current && !signal.aborted)
        failTrack(current.id, error instanceof PlaybackFailure ? error.reason : 'playback', () =>
          playByTransport({ type: 'play' })
        )
      throw new ReportedPlaybackFailure()
    }
  }

  const playByTransport = (command: TransitionCommand) =>
    transition.state === 'running' && transition.command !== 'recoverRemote'
      ? transition.completion
      : withIntent((signal) => runTransition(command, signal))

  const changeVolume = async (volumePercent: number, muted: boolean, preview = false) => {
    const next = { volumePercent, muted, preview }
    volumeIntent = next
    applyVolume(next)
    if (preview) return
    try {
      await waitForTransition()
      if (disposed || volumeIntent !== next) return
      const snapshot = await bridge.dispatch({ type: 'setVolume', volumePercent, muted })
      if (volumeIntent === next) volumeIntent = undefined
      mirrorSnapshot(snapshot)
    } catch {
      if (disposed || volumeIntent !== next) return
      volumeIntent = undefined
      if (mirroredSnapshot) applyVolume(mirroredSnapshot)
      store.playback.error = 'Volume could not be saved'
    }
  }

  const remoteDuration = () => (loadedMedia?.audio?.durationMs ?? 0) / 1000
  const recoverRemote = (position: number, duration: number) =>
    playByTransport({ type: 'recoverRemote', position: Math.min(Math.max(0, position), duration), duration })

  return {
    transfer: async (action, signal) => {
      signal.throwIfAborted()
      const failed = () => new Error('Playback changed during transfer')
      if (disposed || intent || transition.state !== 'idle') throw failed()
      if (action.type === 'deviceQueue') {
        await dispatchQueueEdit(action)
        return mirroredSnapshot?.positionMs ?? 0
      }
      if (action.type === 'control') {
        const command: PlaybackCommand =
          action.action === 'playEntry'
            ? { type: 'skipTo', generation: action.generation, steps: action.steps ?? 0 }
            : action.action === 'seek'
              ? { type: 'seek', positionMs: action.positionMs ?? 0 }
              : { type: action.action }
        await withIntent(async (local) => {
          const combined = AbortSignal.any([signal, local])
          await runTransition(command, combined)
          if (combined.aborted) throw failed()
        })
        if (
          !mirroredSnapshot?.current ||
          mirroredSnapshot.error ||
          store.playback.issue ||
          store.playback.error === SEEK_ERROR_MESSAGE
        )
          throw failed()
        return mirroredSnapshot.positionMs
      }
      if (action.type === 'releaseTransfer') {
        const current = mirroredSnapshot
        if (!current || current.current?.trackId !== action.trackId) throw failed()
        const loaded = isCommittedMedia()
        if (!loaded && current.status === 'playing') throw failed()
        if (loaded) transport.pause()
        const positionMs = loaded ? milliseconds(transport.currentTime) : current.positionMs
        const paused = await bridge.dispatch({ type: 'releaseTransfer', generation: action.generation, positionMs })
        mirrorSnapshot(paused)
        return paused.positionMs
      }
      const trackId = action.type === 'preload' ? action.trackId : action.trackIds[0]
      const generation = remoteGeneration
      const { song } = await resolveSelectedTrack({ trackId }, signal)
      if (!song || !song.jellyfinAudio?.durationMs || signal.aborted) throw failed()
      const url = await waitForIntent(resolveSource(song), signal)
      if (
        !url ||
        signal.aborted ||
        generation !== remoteGeneration ||
        disposed ||
        intent ||
        transition.state !== 'idle'
      )
        throw failed()
      if (action.type === 'preload') {
        await preflightAudio(url, action.positionMs, signal)
        return action.positionMs
      }
      const epoch = mirroredSnapshot?.context.epoch
      await withIntent(async (local) => {
        const combined = AbortSignal.any([signal, local])
        await runTransition(action, combined, {
          trackIds: action.trackIds,
          index: 0,
          song,
          songs: [song],
          remoteGeneration: generation,
          url,
        })
        if (combined.aborted) throw failed()
      })
      if (
        mirroredSnapshot?.context.epoch === epoch ||
        mirroredSnapshot?.current?.trackId !== trackId ||
        mirroredSnapshot.status !== (action.paused ? 'paused' : 'playing') ||
        !isCommittedMedia()
      )
        throw failed()
      return action.paused ? action.positionMs : milliseconds(transport.currentTime)
    },
    clearUpcoming: async () => {
      await waitForTransition()
      await dispatchQueueEdit({ type: 'clearUpcoming' })
    },
    clearPlayback: async () => {
      clearIssue()
      intent?.abort()
      continuation = undefined
      await waitForTransition()
      clearMedia()
      await bridge.dispatch({ type: 'replaceContext', autoplay: false, startIndex: 0, trackIds: [] })
      await bridge.dispatch({ type: 'clearUpcoming' })
      const snapshot = await bridge.dispatch({ type: 'discardQueueUndo' })
      undoTrackIds.clear()
      store.playback.source = undefined
      mirrorSnapshot(snapshot)
    },
    dispose: () => {
      disposed = true
      continuation = undefined
      intent?.abort()
    },
    enqueueSong: async (song) => {
      const songs = Array.isArray(song) ? song : [song]
      if (store.output?.selected)
        return sendPhoneCommand(store, { action: 'append', trackIds: songs.map((track) => track.id) })
      await waitForTransition()
      if (!songs.length) return
      const entries = songs.map(({ id }) => ({ entryId: createQueueId(), trackId: id }))
      metadata.remember(songs)
      for (const entry of entries) pendingQueueTracks.set(entry.entryId, entry.trackId)
      try {
        await dispatchQueueEdit({ type: 'enqueue', entries })
      } finally {
        for (const entry of entries) pendingQueueTracks.delete(entry.entryId)
      }
    },
    mediaPosition: (position) => {
      if (!Number.isFinite(position) || position < 0) return undefined
      const duration = remoteDuration()
      const previous = store.playback.currentTime
      if (!duration) return position
      if (position >= duration) {
        if (position > duration + REMOTE_END_TOLERANCE_SECONDS && !intent && mirroredSnapshot?.status === 'playing') {
          transport.pause()
          void playByTransport({ type: 'ended' }).catch(() => recordPlaybackFailure(store))
        }
        return duration
      }
      if (position + REMOTE_END_TOLERANCE_SECONDS >= previous) return position
      if (!intent && mirroredSnapshot?.status === 'playing') {
        void recoverRemote(previous, duration).catch(() => recordPlaybackFailure(store))
      }
      return undefined
    },
    handleEnded: () => {
      if (intent || mirroredSnapshot?.status !== 'playing') return Promise.resolve()
      const duration = remoteDuration()
      const position = Math.max(store.playback.currentTime, transport.currentTime)
      return duration && position + REMOTE_END_TOLERANCE_SECONDS < duration
        ? recoverRemote(position, duration)
        : playByTransport({ type: 'ended' })
    },
    handleMediaError: async () => {
      if (transition.state === 'running' || intent) return
      const duration = remoteDuration()
      if (duration && mirroredSnapshot?.status === 'playing') {
        await recoverRemote(store.playback.currentTime, duration)
        return
      }
      const media = loadedMedia
      if (!media) return
      await withIntent(async (signal) => {
        let reason: PlaybackReason = 'playback'
        if (media.streamId) {
          reason = (await remotePlaybackFailure(media.streamId)) ?? reason
        } else {
          const song = playbackSong(metadata.get(media.id))
          if (song) {
            try {
              await resolveSource(song)
            } catch (error) {
              if (error instanceof PlaybackFailure) reason = error.reason
            }
          }
        }
        if (signal.aborted || loadedMedia !== media) return
        clearMedia()
        mirrorSnapshot(await bridge.dispatch({ type: 'reportError', code: 'decoder', recoverable: true }))
        if (!signal.aborted) failTrack(media.id, reason, () => playByTransport({ type: 'play' }))
      }).catch(() => recordPlaybackFailure(store))
    },
    initialize,
    isCommittedMedia,
    moveQueuedSong: async (entryId, beforeEntryId) => {
      await waitForTransition()
      await dispatchQueueEdit({ type: 'moveQueueEntry', entryId, beforeEntryId })
    },
    nextSong: () => {
      if (store.output?.selected) return sendPhoneCommand(store, { action: 'next' })
      return !store.playback.current && store.playback.context.length
        ? playContextTrack(0)
        : playByTransport({ type: 'next' })
    },
    observePosition: async () => {
      if (!isCommittedMedia()) return
      const trackId = transport.loadedSongId
      if (!trackId || !Number.isFinite(transport.duration) || transport.duration <= 0) return
      try {
        await bridge.observePosition(
          trackId,
          milliseconds(store.playback.currentTime),
          milliseconds(transport.duration)
        )
      } catch {
        // A concurrent transition or stale media event is safe to ignore.
      }
    },
    pauseSong: async () => {
      if (store.output?.selected) return sendPhoneCommand(store, { action: 'pause' })
      intent?.abort()
      await waitForTransition()
      transport.pause()
      mirrorSnapshot(await bridge.dispatch({ type: 'pause' }))
    },
    playSelection,
    playContextTrack,
    playSong,
    playTracks,
    prevSong: () => {
      if (store.output?.selected) return sendPhoneCommand(store, { action: 'previous' })
      const lastIndex = store.playback.context.length - 1
      return !store.playback.current && lastIndex >= 0
        ? playContextTrack(lastIndex)
        : playByTransport({ type: 'previous' })
    },
    resumeSong: () =>
      store.output?.selected ? sendPhoneCommand(store, { action: 'play' }) : playByTransport({ type: 'play' }),
    retryPlayback: async () => {
      if (store.playback.issue?.reason === 'unreachable') void jellyfinHealth.check(true)
      await retryFailed?.().catch(() => undefined)
    },
    refreshVisibleMetadata,
    invalidateRemoteMetadata: (expired) => {
      remoteGeneration += 1
      if (store.playback.issue && parseJellyfinId(store.playback.issue.trackId)) clearIssue()
      if (continuation && continuation.plan.order.kind !== 'local') continuation.state = { kind: 'idle' }
      metadata.clearRemote(expired ? 'signIn' : undefined)
      refreshMetadataView()
      const trackId = transport.loadedSongId
      if (trackId && parseJellyfinId(trackId)) {
        clearMedia()
        void waitForTransition()
          .then(async () => {
            if (!disposed && mirroredSnapshot?.current?.trackId === trackId) {
              mirrorSnapshot(await bridge.dispatch({ type: 'pause' }))
              if (expired && mirroredSnapshot?.current?.trackId === trackId) {
                failTrack(trackId, 'signIn', () => playByTransport({ type: 'play' }))
              }
            }
          })
          .catch(() => recordPlaybackFailure(store))
      }
    },
    loadQueueThrough: async (index) => {
      const queue = mirroredSnapshot?.queue
      if (!queue || disposed || index < REMOTE_PLAYBACK_BATCH_SIZE - 1 || index >= queue.length) return
      const end = Math.min(index + REMOTE_PLAYBACK_BATCH_SIZE, VISIBLE_QUEUE_LIMIT)
      const ids = queue.slice(0, end).map((entry) => entry.trackId)
      await metadata.resolve(ids)
      refreshMetadataView()
    },
    retryTrackMetadata: async (id) => {
      await metadata.resolve([id], true)
      refreshMetadataView()
    },
    removeQueuedSong: async (entryId) => {
      await waitForTransition()
      await dispatchQueueEdit({ type: 'removeQueueEntry', entryId })
    },
    seekSong: async (positionSeconds) => {
      if (!Number.isFinite(positionSeconds)) return
      if (store.output?.selected)
        return sendPhoneCommand(store, { action: 'seek', positionMs: milliseconds(positionSeconds) })
      const current = mirroredSnapshot?.current
      const epoch = mirroredSnapshot?.context.epoch
      const request = ++seekRequest
      await waitForTransition()
      const active = mirroredSnapshot?.current
      if (
        disposed ||
        !current ||
        !active ||
        request !== seekRequest ||
        epoch !== mirroredSnapshot?.context.epoch ||
        current.trackId !== active.trackId ||
        current.contextIndex !== active.contextIndex ||
        current.queueEntryId !== active.queueEntryId
      )
        return
      await withIntent((signal) => runTransition({ type: 'seek', positionMs: milliseconds(positionSeconds) }, signal))
    },
    setMuted: (muted) => changeVolume(store.playback.volumePercent, muted),
    setRepeatMode: async (repeatMode) => {
      await waitForTransition()
      mirrorSnapshot(await bridge.dispatch({ type: 'setRepeat', repeatMode }))
      refreshVisibleMetadata()
    },
    setShuffleEnabled: async (enabled) => {
      await waitForTransition()
      mirrorSnapshot(
        await bridge.dispatch({
          type: 'setShuffle',
          enabled,
          seed: enabled ? Date.now() : store.playback.shuffleSeed,
        })
      )
      refreshVisibleMetadata()
    },
    setVolumePercent: async (value, mode) => {
      if (mode === 'flush' && !volumeIntent?.preview) return
      const volume = Math.max(0, Math.min(100, Math.round(value)))
      await changeVolume(volume, volume === 0, mode === 'preview')
    },
    undoQueueEdit: async () => {
      await waitForTransition()
      const snapshot = await bridge.dispatch({ type: 'undoQueueEdit' })
      undoTrackIds.clear()
      mirrorSnapshot(snapshot)
    },
  }
}

export function bindPlaybackEvents(
  store: PlaybackStore,
  transport: AudioTransport,
  controller: PlaybackController
): () => void {
  let lastPositionObservation = 0
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  const clearStall = () => {
    clearTimeout(stallTimer)
    stallTimer = undefined
  }
  const watchStall = () => {
    const id = transport.loadedSongId
    if (stallTimer || !id || !parseJellyfinId(id) || !controller.isCommittedMedia() || store.playback.isPaused) return
    const position = transport.currentTime
    stallTimer = setTimeout(() => {
      clearStall()
      if (
        transport.loadedSongId === id &&
        controller.isCommittedMedia() &&
        !store.playback.isPaused &&
        transport.currentTime === position
      ) {
        void controller.handleMediaError()
      }
    }, 3_000)
  }
  const observePosition = (force = false) => {
    const now = Date.now()
    if (!force && now - lastPositionObservation < POSITION_OBSERVATION_INTERVAL_MS) return
    lastPositionObservation = now
    void controller.observePosition()
  }
  const updateTimeline = (durationChanged: boolean) => {
    if (!controller.isCommittedMedia()) return
    const position = controller.mediaPosition(transport.currentTime)
    if (position === undefined) return
    store.playback.currentTime = position
    if (Number.isFinite(transport.duration) && transport.duration > 0) {
      store.playback.duration = transport.duration
    }
    observePosition(durationChanged)
  }
  const unsubscribe = [
    transport.subscribe('durationchange', () => updateTimeline(true)),
    transport.subscribe('timeupdate', () => {
      if (transport.currentTime !== store.playback.currentTime) clearStall()
      updateTimeline(false)
    }),
    transport.subscribe('waiting', watchStall),
    transport.subscribe('stalled', watchStall),
    transport.subscribe('playing', clearStall),
    transport.subscribe('loadstart', clearStall),
    transport.subscribe('play', () => {
      if (controller.isCommittedMedia()) store.playback.isPaused = false
    }),
    transport.subscribe('pause', () => {
      clearStall()
      if (controller.isCommittedMedia()) store.playback.isPaused = true
    }),
    transport.subscribe('ended', () => {
      clearStall()
      if (controller.isCommittedMedia()) void controller.handleEnded().catch(() => undefined)
    }),
    transport.subscribe('error', () => {
      if (controller.isCommittedMedia()) void controller.handleMediaError()
    }),
  ]

  return () => {
    clearStall()
    for (const removeListener of unsubscribe) removeListener()
  }
}

type PendingStart = (player?: PlaybackController) => void

// Queue restoration owns the initial snapshot. Until it commits, only the
// latest selection can start. A failed or disposed player closes the slot.
function waitForRestore(slot: { value: NoSerialize<PendingStart> | null | undefined }) {
  if (slot.value === null) return
  recordPlaybackClientEvent('controller_unavailable')
  slot.value?.()
  return new Promise<PlaybackController | undefined>((resolve) => {
    slot.value = noSerialize<PendingStart>(resolve)
  })
}

export function useAudioPlayer(store: Store) {
  const controller = useSignal<NoSerialize<PlaybackController>>()
  const devices = useSignal<NoSerialize<ReturnType<typeof bindPlaybackDevices>>>()
  const refreshPlaybackDevices = $(async () => {
    await devices.value?.refresh()
  })
  const pendingStart = useSignal<NoSerialize<PendingStart> | null>()
  const equalizer = useSignal<NoSerialize<DesktopEqualizer>>()
  const setEqualizerPreset = $((preset: EqualizerPreset) => {
    store.equalizer.preset = preset
    store.equalizer.message = ''
    try {
      localStorage.setItem(EQUALIZER_STORAGE_KEY, preset)
    } catch {
      store.equalizer.message = 'This preset applies now but could not be saved on this device.'
    }
    equalizer.value?.setPreset(preset)
  })

  const playSong = $(async (song: Song, index: number, source?: PlaybackSource) => {
    const player = controller.value ?? (await waitForRestore(pendingStart))
    return player?.playSong(song, index, source).catch(propagatePreparationError)
  })
  const playSelection = $(async (prepare: QRL<PlaybackPreparation>) => {
    const player = controller.value ?? (await waitForRestore(pendingStart))
    return player?.playSelection(prepare).catch(propagatePreparationError)
  })
  const playTracks = $((songs: Song[], index: number, source?: PlaybackSource) =>
    playSelection($(() => ({ index, songs, source })))
  )
  const playContextTrack = $(async (index: number) =>
    controller.value?.playContextTrack(index).catch(propagatePreparationError)
  )
  const loadQueueThrough = $(async (index: number) => controller.value?.loadQueueThrough(index))
  const retryTrackMetadata = $(async (id: string) => controller.value?.retryTrackMetadata(id))
  const pauseSong = $(async () => controller.value?.pauseSong())
  const resumeSong = $(async () => controller.value?.resumeSong().catch(propagatePreparationError))
  const retryPlayback = $(async () => controller.value?.retryPlayback())
  const nextSong = $(async () => controller.value?.nextSong().catch(propagatePreparationError))
  const prevSong = $(async () => controller.value?.prevSong().catch(propagatePreparationError))
  const enqueueSong = $(async (song: Song | Song[]) => controller.value?.enqueueSong(song))
  const removeQueuedSong = $(async (entryId: string) => controller.value?.removeQueuedSong(entryId))
  const moveQueuedSong = $(async (entryId: string, beforeEntryId?: string | null) =>
    controller.value?.moveQueuedSong(entryId, beforeEntryId)
  )
  const clearUpcoming = $(async () => controller.value?.clearUpcoming())
  const clearPlayback = $(async () => controller.value?.clearPlayback())
  const seekSong = $(async (positionSeconds: number) => controller.value?.seekSong(positionSeconds))
  const setMuted = $(async (muted: boolean) => controller.value?.setMuted(muted))
  const setRepeatMode = $(async (repeatMode: PlaybackSnapshot['repeatMode']) =>
    controller.value?.setRepeatMode(repeatMode)
  )
  const setShuffleEnabled = $(async (enabled: boolean) => controller.value?.setShuffleEnabled(enabled))
  const setVolumePercent = $(async (volumePercent: number, mode?: 'preview' | 'flush') =>
    controller.value?.setVolumePercent(volumePercent, mode)
  )
  const undoQueueEdit = $(async () => controller.value?.undoQueueEdit())

  useVisibleTask$(({ cleanup }) => {
    recordPlaybackClientEvent('initializing')

    const audioElement = new Audio()
    const transport = new BrowserAudioTransport(audioElement, (available) => {
      store.equalizer.message = available ? '' : 'Playing without EQ. Pause and play to try the preset again.'
    })
    equalizer.value = noSerialize(transport.equalizer)
    try {
      store.equalizer.preset = equalizerPreset(localStorage.getItem(EQUALIZER_STORAGE_KEY))
    } catch {
      store.equalizer.preset = 'off'
    }
    transport.equalizer.setPreset(store.equalizer.preset)
    // Keep the decoder, persistence and media clock bound to this computer.
    // Only the visible player changes when an iPhone becomes the output.
    const local = {
      playback: store.playback,
      get output() {
        return store.devices?.output
      },
      get activeView() {
        return store.playback
      },
    }
    const playbackController = createPlaybackController(
      local,
      transport,
      authorizePlaybackSource,
      new NativePlaybackBridge()
    )
    let disposed = false
    let unbindEvents = () => {}
    let unbindCompanion = () => {}
    devices.value = noSerialize(bindPlaybackDevices(store, local.playback))
    let unbindMediaActions = () => {}
    const unbindJellyfin = subscribeJellyfinSession((event) => {
      devices.value?.sessionChanged(event)
      if (event === 'settled') playbackController.refreshVisibleMetadata()
      else playbackController.invalidateRemoteMetadata(event === 'expired')
    })

    const settleStart = (player?: PlaybackController) => {
      pendingStart.value?.(player)
      pendingStart.value = null
    }
    void playbackController
      .initialize()
      .then(() => {
        if (disposed) return
        unbindEvents = bindPlaybackEvents(local, transport, playbackController)
        unbindCompanion = bindCompanionAudio(playbackController.transfer)
        if ('mediaSession' in navigator) {
          unbindMediaActions = bindPlaybackMediaActions(navigator.mediaSession, {
            next: () => playbackController.nextSong(),
            pause: () => playbackController.pauseSong(),
            play: () => playbackController.resumeSong(),
            previous: () => playbackController.prevSong(),
          })
        }
        controller.value = noSerialize(playbackController)
        settleStart(playbackController)
        recordPlaybackClientEvent('ready')
      })
      .catch(() => {
        if (!disposed) {
          recordPlaybackClientEvent('initialization_failed')
          settleStart()
          recordPlaybackFailure(store)
        }
      })

    cleanup(() => {
      disposed = true
      settleStart()
      playbackController.dispose()
      controller.value = undefined
      unbindEvents()
      devices.value?.dispose()
      devices.value = undefined
      unbindCompanion()
      unbindMediaActions()
      unbindJellyfin()
      transport.clear()
      equalizer.value = undefined
      transport.equalizer.dispose()
    })
  })

  useVisibleTask$(({ track }) => {
    const current = track(() => playbackSong(store.playback.current))
    const isPaused = track(() => store.playback.isPaused)
    if (!('mediaSession' in navigator)) return

    syncPlaybackMediaSession(
      navigator.mediaSession,
      current,
      isPaused,
      typeof MediaMetadata === 'function' ? (metadata) => new MediaMetadata(metadata) : undefined
    )
  })

  return {
    clearUpcoming,
    clearPlayback,
    enqueueSong,
    moveQueuedSong,
    nextSong,
    pauseSong,
    playSelection,
    playContextTrack,
    playSong,
    playTracks,
    prevSong,
    resumeSong,
    retryPlayback,
    refreshPlaybackDevices,
    removeQueuedSong,
    loadQueueThrough,
    retryTrackMetadata,
    seekSong,
    setEqualizerPreset,
    setMuted,
    setRepeatMode,
    setShuffleEnabled,
    setVolumePercent,
    undoQueueEdit,
  }
}
