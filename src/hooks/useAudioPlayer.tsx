import { $, noSerialize, useSignal, useVisibleTask$, type NoSerialize, type QRL } from '@builder.io/qwik'

import type { PlaybackPreparation, PlaybackSource, Song, Store } from '~/App'
import { parseJellyfinId } from '~/jellyfin/model'
import { BrowserAudioTransport, type AudioTransport } from '~/services/audio-transport'
import { CatalogOrderChanged, readCatalogContinuation, type CatalogContinuation } from '~/services/catalog-continuation'
import {
  EQUALIZER_STORAGE_KEY,
  equalizerPreset,
  type DesktopEqualizer,
  type EqualizerPreset,
} from '~/services/desktop-equalizer'
import { subscribeJellyfinSession } from '~/services/jellyfin'
import { bindPlaybackMediaActions, syncPlaybackMediaSession } from '~/services/media-session'
import { authorizePlaybackSource, PlaybackSourceAccessError } from '~/services/media-source'
import { invoke } from '~/services/native-command'
import {
  NativePlaybackBridge,
  type PlaybackBridge,
  type PlaybackCommand,
  type PlaybackSelection,
  type PlaybackSnapshot,
} from '~/services/playback-client'
import { PlaybackMetadata, REMOTE_PLAYBACK_BATCH_SIZE } from '~/services/playback-metadata'
import {
  commitPlaybackView,
  PLAYBACK_ACCESS_ERROR_MESSAGE,
  PLAYBACK_ERROR_MESSAGE,
  playbackSong,
  projectPlaybackView,
} from '~/services/playback-view'

export {
  PLAYBACK_ACCESS_ERROR_MESSAGE,
  PLAYBACK_ERROR_MESSAGE,
  PLAYBACK_PERSISTENCE_WARNING_MESSAGE,
} from '~/services/playback-view'

const POSITION_OBSERVATION_INTERVAL_MS = 250
const CONTEXT_LOOKAHEAD_TRACKS = 8
const REMOTE_END_TOLERANCE_SECONDS = 1
const REMOTE_RECOVERY_TIMEOUT_MS = 8_000
const REMOTE_INTERRUPTED_MESSAGE = 'Jellyfin playback was interrupted. Press Play to resume.'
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

type PlaybackStore = Pick<Store, 'playback'>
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
  clearUpcoming(): Promise<void>
  clearPlayback(): Promise<void>
  dispose(): void
  enqueueSong(song: Song): Promise<void>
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
  removeQueuedSong(entryId: string): Promise<void>
  refreshVisibleMetadata(): void
  invalidateRemoteMetadata(expired?: boolean): void
  retryTrackMetadata(id: string): Promise<void>
  seekSong(positionSeconds: number): Promise<void>
  setMuted(muted: boolean): Promise<void>
  setRepeatMode(repeatMode: PlaybackSnapshot['repeatMode']): Promise<void>
  setShuffleEnabled(enabled: boolean): Promise<void>
  setVolumePercent(volumePercent: number): Promise<void>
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

function recordPlaybackFailure(store: PlaybackStore): void {
  store.playback.error = PLAYBACK_ERROR_MESSAGE
  store.playback.isPaused = true
}

function recordSourceFailure(store: PlaybackStore, error: unknown): void {
  store.playback.error =
    error instanceof PlaybackSourceAccessError ? PLAYBACK_ACCESS_ERROR_MESSAGE : PLAYBACK_ERROR_MESSAGE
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
  let disposed = false
  let transition: TransitionState = { state: 'idle' }
  let intent: AbortController | undefined
  let loadedMedia: LoadedMedia | undefined
  let seekRequest = 0
  let attemptedRecovery = false

  const loadMedia = (media: LoadedMedia, position = 0, forceOffset = false) => {
    const duration = (media.audio?.durationMs ?? 0) / 1000
    const origin =
      duration > 0 && (forceOffset || (media.audio?.transcodes && position > 0))
        ? Math.max(0, Math.min(position, jellyfinTailStart(duration)))
        : undefined
    loadedMedia = { ...media, origin }
    let url = media.url
    if (media.audio) {
      const stream = new URL(media.url)
      remoteStreamSequence += 1
      stream.searchParams.set('streamId', `${Date.now().toString(36)}-${remoteStreamSequence.toString(36)}`)
      if (origin !== undefined) stream.searchParams.set('startMs', String(milliseconds(origin)))
      url = stream.href
    }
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

  const playMedia = async (signal?: AbortSignal, timeoutMs?: number): Promise<boolean> => {
    if (signal?.aborted) return false
    if (!signal) {
      await transport.play()
      return true
    }
    let interrupt = () => {}
    const superseded = new Promise<boolean>((resolve) => {
      interrupt = () => {
        transport.pause()
        resolve(false)
      }
      signal.addEventListener('abort', interrupt, { once: true })
    })
    const timeout = timeoutMs === undefined ? undefined : setTimeout(interrupt, timeoutMs)
    try {
      return await Promise.race([transport.play().then(() => !signal.aborted), superseded])
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', interrupt)
    }
  }

  const resolveSelectedSong = async (
    selection: Pick<PlaybackSelection, 'trackId'> | null | undefined,
    signal: AbortSignal
  ) => {
    if (!selection || signal.aborted) return undefined
    const id = selection.trackId
    if (metadata.get(id).state !== 'ready') await waitForIntent(metadata.resolve([id], true), signal)
    return signal.aborted ? undefined : playbackSong(metadata.get(id))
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
    const cursor = snapshot.context.cursor ?? -1
    const visible = new Set([
      ...(snapshot.current ? [snapshot.current.trackId] : []),
      ...snapshot.queue.slice(0, REMOTE_PLAYBACK_BATCH_SIZE).map((entry) => entry.trackId),
      ...snapshot.context.order.slice(cursor + 1, cursor + 6).map((index) => snapshot.context.trackIds[index]),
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
    commitPlaybackView(store.playback, playback)
    transport.muted = snapshot.muted
    transport.volume = snapshot.volumePercent / 100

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
    selection?: PreparedPlayback
  ): Promise<void> => {
    const previousMedia = loadedMedia
    const previousPosition = transport.currentTime
    let mediaChanged = false

    const rollback = async (code?: 'decoder' | 'unavailable') => {
      if (!snapshot.transitionPending) {
        transport.pause()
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

    const song =
      selection?.song.id === snapshot.current?.trackId
        ? selection?.song
        : await resolveSelectedSong(snapshot.current, signal)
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
      throw new Error(PLAYBACK_ERROR_MESSAGE)
    }

    let source: string | undefined
    try {
      if (transport.loadedSongId !== song.id) {
        source = selection?.url ?? (await waitForIntent(resolveSource(song), signal))
      }
    } catch (error) {
      if (signal.aborted) {
        await rollback()
        return
      }
      recordPlaybackClientEvent('source_authorization_failed')
      await rollback('unavailable')
      recordSourceFailure(store, error)
      throw new Error(PLAYBACK_ERROR_MESSAGE)
    }

    if (signal.aborted) {
      await rollback()
      return
    }

    try {
      mediaChanged = true
      const position = snapshot.positionMs / 1000
      if (source !== undefined) {
        loadMedia({ url: source, id: song.id, audio: song.jellyfinAudio }, position)
      } else if (
        loadedMedia &&
        ((loadedMedia.origin !== undefined && position < loadedMedia.origin) ||
          (loadedMedia.audio?.transcodes && position === 0))
      ) {
        loadMedia(loadedMedia, position)
      } else {
        transport.currentTime = position
      }
      if ((await playMedia(signal)) && !signal.aborted) {
        const committed = await bridge.dispatch(
          snapshot.transitionPending ? { type: 'commitTransition' } : { type: 'play' }
        )
        mirrorSnapshot(committed, selection)
        attemptedRecovery = false
        return
      }
    } catch (error) {
      if (!signal.aborted) {
        recordPlaybackClientEvent('media_play_failed')
        await rollback('decoder').catch(() => recordPlaybackFailure(store))
        throw new Error(PLAYBACK_ERROR_MESSAGE, { cause: error })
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
        await transport.waitForMetadata?.(signal)
        if (!signal.aborted) return true
      }
    } catch {
      if (!signal.aborted) store.playback.error = SEEK_ERROR_MESSAGE
    }
    if (!disposed && loadedMedia === requested) {
      loadMedia(previous, previousPosition, previous.origin !== undefined)
      if (playing) void transport.play().catch(() => recordPlaybackFailure(store))
    }
    return false
  }

  const recoverRemoteMedia = async (media: LoadedMedia, position: number, duration: number, signal: AbortSignal) => {
    let resumed = false
    if (!attemptedRecovery) {
      attemptedRecovery = true
      try {
        loadMedia(media, position, true)
        resumed = await playMedia(signal, REMOTE_RECOVERY_TIMEOUT_MS)
      } catch {
        // The manual retry can reauthorize the asset after a failed recovery.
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
      store.playback.error = REMOTE_INTERRUPTED_MESSAGE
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
      await playPreparedTransition(snapshot, signal, selection)
    } else {
      mirrorSnapshot(snapshot)
      if (!snapshot.current) transport.pause()
      else if (command.type === 'previous') {
        await seekLoadedMedia(snapshot.positionMs / 1000, snapshot.status === 'playing', signal)
      }
    }
    if (
      command.type === 'replaceContext' &&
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
    await metadata.resolve([...snapshotTrackIds(snapshot)].filter((id) => !parseJellyfinId(id)))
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

  const startSelection = (
    prepare: (signal: AbortSignal) => PlaybackInput | undefined | Promise<PlaybackInput | undefined>
  ) =>
    withIntent(async (signal) => {
      const generation = remoteGeneration
      const selection = await prepare(signal)
      if (!selection || signal.aborted) return
      const { song } = selection
      const lostAuthorization = () => generation !== remoteGeneration && Boolean(parseJellyfinId(song.id))
      if (lostAuthorization()) return
      let url: string | undefined
      try {
        url = loadedMedia?.id === song.id ? loadedMedia.url : await waitForIntent(resolveSource(song), signal)
        if (!url && !signal.aborted) throw new Error(PLAYBACK_ERROR_MESSAGE)
      } catch (error) {
        if (signal.aborted) return
        recordPlaybackClientEvent('source_authorization_failed')
        store.playback.error =
          error instanceof PlaybackSourceAccessError ? PLAYBACK_ACCESS_ERROR_MESSAGE : PLAYBACK_ERROR_MESSAGE
        throw new Error(PLAYBACK_ERROR_MESSAGE, { cause: error })
      }
      if (signal.aborted || !url || lostAuthorization()) return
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
      const context = store.playback.context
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
      const context = store.playback.context
      const track = context[index]
      if (!track) return undefined
      const source = store.playback.source
      const song = playbackSong(track) ?? (await resolveSelectedSong({ trackId: track.id }, signal))
      if (!song && !signal.aborted) {
        refreshMetadataView()
        throw new Error(PLAYBACK_ERROR_MESSAGE)
      }
      const existingPlan = continuation && continuationAuthorized(continuation) ? continuation.plan : undefined
      return song
        ? { song, songs: [song], index, trackIds: context.map((item) => item.id), source, continuation: existingPlan }
        : undefined
    })

  const resumeCurrent = async (signal: AbortSignal) => {
    const selection = mirroredSnapshot?.current
    const current = selection ? await resolveSelectedSong(selection, signal) : playbackSong(store.playback.current)
    if (signal.aborted) return
    if (selection && !current) {
      mirrorSnapshot(await bridge.dispatch({ type: 'reportError', code: 'unavailable', recoverable: true }))
      throw new Error(PLAYBACK_ERROR_MESSAGE)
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
        recordSourceFailure(store, error)
        throw new Error(PLAYBACK_ERROR_MESSAGE)
      }
    }
    try {
      if (await playMedia(signal)) {
        mirrorSnapshot(await bridge.dispatch({ type: 'play' }))
        attemptedRecovery = false
      }
    } catch {
      if (signal.aborted) return
      try {
        mirrorSnapshot(await bridge.dispatch({ type: 'reportError', code: 'decoder', recoverable: true }))
      } catch {
        recordPlaybackFailure(store)
      }
      throw new Error(PLAYBACK_ERROR_MESSAGE)
    }
  }

  const playByTransport = (command: TransitionCommand) =>
    transition.state === 'running' && transition.command !== 'recoverRemote'
      ? transition.completion
      : withIntent((signal) => runTransition(command, signal))

  const remoteDuration = () => (loadedMedia?.audio?.durationMs ?? 0) / 1000
  const recoverRemote = (position: number, duration: number) =>
    playByTransport({ type: 'recoverRemote', position: Math.min(Math.max(0, position), duration), duration })

  return {
    clearUpcoming: async () => {
      await waitForTransition()
      await dispatchQueueEdit({ type: 'clearUpcoming' })
    },
    clearPlayback: async () => {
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
      await waitForTransition()
      const entryId = createQueueId()
      metadata.remember([song])
      pendingQueueTracks.set(entryId, song.id)
      try {
        await dispatchQueueEdit({ type: 'enqueue', entries: [{ entryId, trackId: song.id }] })
      } finally {
        pendingQueueTracks.delete(entryId)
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
      try {
        mirrorSnapshot(await bridge.dispatch({ type: 'reportError', code: 'decoder', recoverable: true }))
      } catch {
        recordPlaybackFailure(store)
      }
    },
    initialize,
    isCommittedMedia,
    moveQueuedSong: async (entryId, beforeEntryId) => {
      await waitForTransition()
      await dispatchQueueEdit({ type: 'moveQueueEntry', entryId, beforeEntryId })
    },
    nextSong: () => {
      const first = playbackSong(store.playback.context[0])
      return !store.playback.current && first
        ? playSong(first, 0, store.playback.source)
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
      const lastIndex = store.playback.context.length - 1
      const last = playbackSong(store.playback.context[lastIndex])
      return !store.playback.current && last
        ? playSong(last, lastIndex, store.playback.source)
        : playByTransport({ type: 'previous' })
    },
    resumeSong: () => playByTransport({ type: 'play' }),
    refreshVisibleMetadata,
    invalidateRemoteMetadata: (expired) => {
      remoteGeneration += 1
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
            }
          })
          .catch(() => recordPlaybackFailure(store))
      }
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
    setMuted: async (muted) => {
      await waitForTransition()
      mirrorSnapshot(
        await bridge.dispatch({
          type: 'setVolume',
          muted,
          volumePercent: store.playback.volumePercent,
        })
      )
    },
    setRepeatMode: async (repeatMode) => {
      await waitForTransition()
      mirrorSnapshot(await bridge.dispatch({ type: 'setRepeat', repeatMode }))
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
    },
    setVolumePercent: async (volumePercent) => {
      await waitForTransition()
      const boundedVolume = Math.max(0, Math.min(100, Math.round(volumePercent)))
      mirrorSnapshot(
        await bridge.dispatch({
          type: 'setVolume',
          muted: boundedVolume === 0,
          volumePercent: boundedVolume,
        })
      )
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
    transport.subscribe('timeupdate', () => updateTimeline(false)),
    transport.subscribe('play', () => {
      if (controller.isCommittedMedia()) store.playback.isPaused = false
    }),
    transport.subscribe('pause', () => {
      if (controller.isCommittedMedia()) store.playback.isPaused = true
    }),
    transport.subscribe('ended', () => {
      if (controller.isCommittedMedia()) void controller.handleEnded().catch(() => undefined)
    }),
    transport.subscribe('error', () => {
      if (controller.isCommittedMedia()) void controller.handleMediaError()
    }),
  ]

  return () => {
    for (const removeListener of unsubscribe) removeListener()
  }
}

export function useAudioPlayer(store: Store) {
  const controller = useSignal<NoSerialize<PlaybackController>>()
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
    if (!controller.value) {
      recordPlaybackClientEvent('controller_unavailable')
      recordPlaybackFailure(store)
      throw new Error(PLAYBACK_ERROR_MESSAGE)
    }
    return controller.value.playSong(song, index, source)
  })
  const playSelection = $(async (prepare: QRL<PlaybackPreparation>) => {
    if (!controller.value) {
      recordPlaybackClientEvent('controller_unavailable')
      recordPlaybackFailure(store)
      throw new Error(PLAYBACK_ERROR_MESSAGE)
    }
    return controller.value.playSelection(prepare)
  })
  const playTracks = $((songs: Song[], index: number, source?: PlaybackSource) =>
    playSelection($(() => ({ index, songs, source })))
  )
  const playContextTrack = $(async (index: number) => controller.value?.playContextTrack(index))
  const retryTrackMetadata = $(async (id: string) => controller.value?.retryTrackMetadata(id))
  const pauseSong = $(async () => controller.value?.pauseSong())
  const resumeSong = $(async () => controller.value?.resumeSong())
  const nextSong = $(async () => controller.value?.nextSong())
  const prevSong = $(async () => controller.value?.prevSong())
  const enqueueSong = $(async (song: Song) => controller.value?.enqueueSong(song))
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
  const setVolumePercent = $(async (volumePercent: number) => controller.value?.setVolumePercent(volumePercent))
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
    const playbackController = createPlaybackController(
      store,
      transport,
      authorizePlaybackSource,
      new NativePlaybackBridge()
    )
    let disposed = false
    let unbindEvents = () => {}
    let unbindMediaActions = () => {}
    const unbindJellyfin = subscribeJellyfinSession((event) => {
      if (event === 'settled') playbackController.refreshVisibleMetadata()
      else playbackController.invalidateRemoteMetadata(event === 'expired')
    })

    void playbackController
      .initialize()
      .then(() => {
        if (disposed) return
        unbindEvents = bindPlaybackEvents(store, transport, playbackController)
        if ('mediaSession' in navigator) {
          unbindMediaActions = bindPlaybackMediaActions(navigator.mediaSession, {
            next: () => playbackController.nextSong(),
            pause: () => playbackController.pauseSong(),
            play: () => playbackController.resumeSong(),
            previous: () => playbackController.prevSong(),
          })
        }
        controller.value = noSerialize(playbackController)
        recordPlaybackClientEvent('ready')
      })
      .catch(() => {
        if (!disposed) {
          recordPlaybackClientEvent('initialization_failed')
          recordPlaybackFailure(store)
        }
      })

    cleanup(() => {
      disposed = true
      playbackController.dispose()
      controller.value = undefined
      unbindEvents()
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
    removeQueuedSong,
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
