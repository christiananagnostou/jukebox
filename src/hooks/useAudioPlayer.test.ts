import { describe, expect, it, vi } from 'vitest'

import type { Song, Store } from '~/App'
import type { AudioTransport, AudioTransportEvent } from '~/services/audio-transport'
import { captureCatalogContinuation, type readCatalogContinuation } from '~/services/catalog-continuation'
import { jellyfinHealth } from '~/services/jellyfin'
import type {
  PlaybackBridge,
  PlaybackCommand,
  PlaybackPositionState,
  PlaybackSnapshot,
} from '~/services/playback-client'
import { PlaybackFailure } from '~/services/playback-issue'
import { PlaybackMetadata } from '~/services/playback-metadata'
import { createPlaybackViewState, playbackSong, readyPlaybackTrack } from '~/services/playback-view'

import {
  bindPlaybackEvents,
  createPlaybackController,
  PLAYBACK_ERROR_MESSAGE,
  PLAYBACK_PERSISTENCE_WARNING_MESSAGE,
  type PlaybackController,
} from './useAudioPlayer'

const song = (id: string, metadata: Partial<Song> = {}): Song => ({
  id,
  path: `/music/${id}.flac`,
  file: `${id}.flac`,
  title: id,
  album: 'Album',
  artist: 'Artist',
  genre: '',
  bpm: 0,
  compilation: 0,
  date: '',
  encoder: '',
  trackTotal: 1,
  trackNumber: 1,
  codec: 'flac',
  duration: '0:03:00.000',
  sampleRate: '44100',
  side: 1,
  startTime: 0,
  favorRating: 0,
  dateAdded: '2026-08-26T00:00:00.000Z',
  visualsPath: '',
  ...metadata,
})

function emptySnapshot(): PlaybackSnapshot {
  return {
    canUndoQueueEdit: false,
    context: { cursor: null, order: [], trackIds: [] },
    current: null,
    durationMs: 0,
    error: null,
    history: [],
    muted: false,
    persistenceWarning: false,
    positionMs: 0,
    queue: [],
    repeatMode: 'off',
    revision: 0,
    schemaVersion: 1,
    shuffle: { enabled: false, seed: 1 },
    status: 'stopped',
    transitionPending: false,
    volumePercent: 100,
  }
}

const cloneSnapshot = (snapshot: PlaybackSnapshot): PlaybackSnapshot => structuredClone(snapshot)

class FakePlaybackBridge implements PlaybackBridge {
  commands: PlaybackCommand[] = []
  observations: Array<{ durationMs: number; positionMs: number; trackId: string }> = []
  private queueUndo?: PlaybackSnapshot['queue']
  private rollback?: { queueUndo?: PlaybackSnapshot['queue']; snapshot: PlaybackSnapshot }
  private snapshot: PlaybackSnapshot

  constructor(snapshot: PlaybackSnapshot = emptySnapshot()) {
    this.snapshot = cloneSnapshot(snapshot)
  }

  async getSnapshot(): Promise<PlaybackSnapshot> {
    return cloneSnapshot(this.snapshot)
  }

  async dispatch(command: PlaybackCommand): Promise<PlaybackSnapshot> {
    this.commands.push(command)
    if (this.rollback && !['commitTransition', 'cancelTransition', 'rejectTransition'].includes(command.type)) {
      throw { code: 'transition_pending' }
    }

    if (command.type === 'commitTransition') {
      if (!this.rollback) throw { code: 'no_pending_transition' }
      this.rollback = undefined
      this.snapshot.transitionPending = false
      this.snapshot.revision += 1
      return cloneSnapshot(this.snapshot)
    }
    if (command.type === 'rejectTransition' || command.type === 'cancelTransition') {
      if (!this.rollback) throw { code: 'no_pending_transition' }
      const revision = this.snapshot.revision + 1
      this.snapshot = this.rollback.snapshot
      this.queueUndo = this.rollback.queueUndo
      this.rollback = undefined
      if (command.type === 'rejectTransition') {
        this.snapshot.error = { code: command.code, recoverable: command.recoverable }
        this.snapshot.status = 'paused'
      }
      this.snapshot.revision = revision
      this.snapshot.transitionPending = false
      return cloneSnapshot(this.snapshot)
    }

    const before = cloneSnapshot(this.snapshot)
    const beforeQueueUndo = this.queueUndo ? structuredClone(this.queueUndo) : undefined
    let changed = true
    switch (command.type) {
      case 'releaseTransfer':
        this.snapshot.positionMs = command.positionMs
        this.snapshot.status = 'paused'
        break
      case 'receiveTransfer':
      case 'replaceContext': {
        const startIndex = command.type === 'receiveTransfer' ? 0 : command.startIndex
        this.snapshot.context = {
          cursor: command.trackIds.length ? startIndex : null,
          epoch: before.revision + 1,
          order: command.trackIds.map((_, index) => index),
          trackIds: [...command.trackIds],
        }
        this.snapshot.current = command.trackIds[startIndex]
          ? {
              contextIndex: startIndex,
              queueEntryId: null,
              resumeContextIndex: null,
              trackId: command.trackIds[startIndex],
            }
          : null
        this.snapshot.history = []
        this.snapshot.positionMs = 0
        this.snapshot.durationMs = 0
        this.snapshot.error = null
        this.snapshot.status = this.snapshot.current
          ? command.type === 'receiveTransfer' || command.autoplay
            ? 'playing'
            : 'paused'
          : 'stopped'
        if (command.type === 'receiveTransfer') {
          this.snapshot.queue = []
          this.snapshot.durationMs = command.durationMs
          this.snapshot.positionMs = command.positionMs
        }
        break
      }
      case 'extendContext': {
        const context = this.snapshot.context
        if (context.epoch !== command.contextEpoch || context.trackIds.length !== command.expectedLength) {
          throw { code: 'stale_context' }
        }
        context.order.push(...command.trackIds.map((_, index) => command.expectedLength + index))
        context.trackIds.push(...command.trackIds)
        break
      }
      case 'enqueue':
        this.snapshot.queue.push(...command.entries)
        break
      case 'clearUpcoming':
        changed = this.snapshot.queue.length > 0
        this.snapshot.queue = []
        break
      case 'undoQueueEdit':
        if (!this.queueUndo) throw { code: 'invalid_command' }
        this.snapshot.queue = this.queueUndo
        this.queueUndo = undefined
        this.snapshot.canUndoQueueEdit = false
        break
      case 'discardQueueUndo':
        changed = Boolean(this.queueUndo)
        this.queueUndo = undefined
        this.snapshot.canUndoQueueEdit = false
        break
      case 'next':
      case 'ended': {
        if (command.type === 'ended' && this.snapshot.repeatMode === 'one') {
          this.snapshot.positionMs = 0
          this.snapshot.error = null
          break
        }
        if (this.snapshot.current) this.snapshot.history.push(this.snapshot.current)
        const queued = this.snapshot.queue.shift()
        if (queued) {
          this.snapshot.current = {
            contextIndex: null,
            queueEntryId: queued.entryId,
            resumeContextIndex: this.snapshot.context.cursor,
            trackId: queued.trackId,
          }
        } else {
          const cursor = this.snapshot.context.cursor
          const next = cursor === null || cursor === undefined ? 0 : cursor + 1
          const trackId = this.snapshot.context.trackIds[next]
          this.snapshot.context.cursor = trackId ? next : null
          this.snapshot.current = trackId
            ? { contextIndex: next, queueEntryId: null, resumeContextIndex: null, trackId }
            : null
        }
        this.snapshot.positionMs = 0
        this.snapshot.durationMs = 0
        this.snapshot.status = this.snapshot.current ? 'playing' : 'stopped'
        break
      }
      case 'previous':
        if (this.snapshot.positionMs > 10_000) {
          this.snapshot.positionMs = 0
        } else {
          const previous = this.snapshot.history.pop()
          changed = Boolean(previous)
          if (previous) this.snapshot.current = previous
        }
        break
      case 'play':
        changed = this.snapshot.status !== 'playing'
        if (this.snapshot.current) {
          this.snapshot.status = 'playing'
          this.snapshot.error = null
        }
        break
      case 'pause':
        changed = this.snapshot.status === 'playing'
        this.snapshot.status = 'paused'
        break
      case 'reportError':
        this.snapshot.error = { code: command.code, recoverable: command.recoverable }
        this.snapshot.status = 'paused'
        break
      case 'clearError':
        changed = Boolean(this.snapshot.error)
        this.snapshot.error = null
        break
      case 'seek':
        this.snapshot.positionMs = command.positionMs
        break
      case 'updateDuration':
        this.snapshot.durationMs = command.durationMs
        break
      case 'removeQueueEntry':
        this.snapshot.queue = this.snapshot.queue.filter((entry) => entry.entryId !== command.entryId)
        break
      case 'moveQueueEntry': {
        const from = this.snapshot.queue.findIndex((entry) => entry.entryId === command.entryId)
        if (from < 0) throw { code: 'invalid_command' }
        const [entry] = this.snapshot.queue.splice(from, 1)
        const to = command.beforeEntryId
          ? this.snapshot.queue.findIndex((queued) => queued.entryId === command.beforeEntryId)
          : this.snapshot.queue.length
        if (to < 0) throw { code: 'invalid_command' }
        this.snapshot.queue.splice(to, 0, entry)
        break
      }
      case 'setRepeat':
        changed = this.snapshot.repeatMode !== command.repeatMode
        this.snapshot.repeatMode = command.repeatMode
        break
      case 'setShuffle':
        changed = this.snapshot.shuffle.enabled !== command.enabled || this.snapshot.shuffle.seed !== command.seed
        this.snapshot.shuffle = { enabled: command.enabled, seed: command.seed }
        break
      case 'markUnavailable':
        break
      case 'setVolume':
        changed = this.snapshot.muted !== command.muted || this.snapshot.volumePercent !== command.volumePercent
        this.snapshot.muted = command.muted
        this.snapshot.volumePercent = command.volumePercent
        break
    }

    const queueEdit =
      command.type === 'enqueue' ||
      command.type === 'removeQueueEntry' ||
      command.type === 'moveQueueEntry' ||
      command.type === 'clearUpcoming'
    if (changed && queueEdit) {
      this.queueUndo = before.queue
      this.snapshot.canUndoQueueEdit = true
    }
    const playbackStructureChanged =
      JSON.stringify(before.context) !== JSON.stringify(this.snapshot.context) ||
      JSON.stringify(before.current) !== JSON.stringify(this.snapshot.current) ||
      JSON.stringify(before.queue) !== JSON.stringify(this.snapshot.queue)
    const invalidatesQueueUndo =
      command.type === 'receiveTransfer' ||
      command.type === 'replaceContext' ||
      command.type === 'next' ||
      command.type === 'previous' ||
      command.type === 'ended' ||
      command.type === 'markUnavailable'
    if (changed && invalidatesQueueUndo && playbackStructureChanged) {
      this.queueUndo = undefined
      this.snapshot.canUndoQueueEdit = false
    }
    if (changed) this.snapshot.revision += 1
    const selectionChanged = JSON.stringify(before.current) !== JSON.stringify(this.snapshot.current)
    const needsConfirmation =
      command.type === 'receiveTransfer' ||
      (command.type === 'replaceContext' && command.autoplay) ||
      command.type === 'next' ||
      command.type === 'previous' ||
      command.type === 'ended' ||
      command.type === 'markUnavailable'
    if (
      changed &&
      needsConfirmation &&
      (selectionChanged || command.type === 'replaceContext' || command.type === 'receiveTransfer') &&
      this.snapshot.current
    ) {
      this.rollback = { queueUndo: beforeQueueUndo, snapshot: before }
      this.snapshot.transitionPending = true
    }
    return cloneSnapshot(this.snapshot)
  }

  async observePosition(trackId: string, positionMs: number, durationMs: number): Promise<PlaybackPositionState> {
    this.observations.push({ durationMs, positionMs, trackId })
    this.snapshot.positionMs = Math.min(positionMs, durationMs)
    this.snapshot.durationMs = durationMs
    this.snapshot.revision += 1
    return { durationMs, positionMs: this.snapshot.positionMs, revision: this.snapshot.revision }
  }
}

class FakeAudioTransport implements AudioTransport {
  currentTime = 0
  duration = 0
  loadedSongId?: string
  muted = false
  volume = 1
  seekable = true
  loadedSources: Array<{ songId: string; source: string }> = []
  pauseCalls = 0
  playCalls = 0
  private readonly listeners = new Map<AudioTransportEvent, Set<() => void>>()
  private readonly playResults: Array<Promise<void>> = []

  clear(): void {
    this.loadedSongId = undefined
  }

  load(source: string, songId: string, timeline?: Parameters<AudioTransport['load']>[2]): void {
    this.loadedSongId = songId
    if (timeline?.duration) this.duration = timeline.duration
    this.loadedSources.push({ songId, source })
  }

  canSeekTo(): boolean {
    return this.seekable
  }

  pause(): void {
    this.pauseCalls += 1
  }

  play(): Promise<void> {
    this.playCalls += 1
    return this.playResults.shift() || Promise.resolve()
  }

  subscribe(event: AudioTransportEvent, listener: () => void): () => void {
    const listeners = this.listeners.get(event) || new Set()
    listeners.add(listener)
    this.listeners.set(event, listeners)
    return () => listeners.delete(listener)
  }

  emit(event: AudioTransportEvent): void {
    for (const listener of this.listeners.get(event) || []) listener()
  }

  listenerCount(event: AudioTransportEvent): number {
    return this.listeners.get(event)?.size || 0
  }

  queuePlay(result: Promise<void>): void {
    this.playResults.push(result)
  }
}

function playbackStore(context: Song[] = []): Pick<Store, 'playback'> {
  return {
    playback: { ...createPlaybackViewState(), context: context.map(readyPlaybackTrack) },
  }
}

function queueItem(entryId: string, track: Song) {
  return { entryId, track: readyPlaybackTrack(track) }
}

function setup(store = playbackStore()): {
  bridge: FakePlaybackBridge
  controller: PlaybackController
  store: Pick<Store, 'playback'>
  transport: FakeAudioTransport
} {
  const bridge = new FakePlaybackBridge()
  const transport = new FakeAudioTransport()
  let nextQueueId = 0
  const controller = createPlaybackController(store, transport, async (track) => `asset:${track.path}`, bridge, {
    createQueueId: () => {
      nextQueueId += 1
      return `entry-${nextQueueId}`
    },
  })
  return { bridge, controller, store, transport }
}

const flushPromises = () => new Promise<void>((resolve) => setImmediate(resolve))

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

describe('native-backed playback controller', () => {
  it('transfers a repeated track at the final position and releases the actual media clock exactly once', async () => {
    const remote = song('jf_0123456789abcdef0123456789abcdef_a1_f1', {
      jellyfinAudio: { durationMs: 246000, transcodes: false },
    })
    const { controller, transport, bridge, store } = setup(playbackStore([remote]))
    await controller.playTracks([remote], 0)
    await controller.enqueueSong(song('unrelated'))
    const signal = new AbortController().signal
    const transfer = {
      type: 'receiveTransfer',
      generation: 3,
      trackIds: [remote.id, remote.id],
      positionMs: 103271,
      durationMs: 246000,
    } as const
    expect(await controller.transfer({ ...transfer, trackIds: [...transfer.trackIds] }, signal)).toBe(103271)
    expect(new URL(transport.loadedSources.at(-1)!.source).searchParams.get('startMs')).toBe('103271')
    expect((await bridge.getSnapshot()).context.trackIds).toEqual([remote.id, remote.id])
    expect(store.playback.queue).toHaveLength(0)
    transport.currentTime = 113.625
    await expect(
      controller.transfer({ type: 'releaseTransfer', generation: 5, trackId: 'wrong' }, signal)
    ).rejects.toThrow()
    expect(transport.pauseCalls).toBe(0)
    expect(await controller.transfer({ type: 'releaseTransfer', generation: 5, trackId: remote.id }, signal)).toBe(
      113625
    )
    expect(transport.pauseCalls).toBe(1)
    expect(store.playback.isPaused).toBe(true)
    expect((await bridge.getSnapshot()).positionMs).toBe(113625)
  })
  it('reports a superseded phone command as failed and keeps the newer desktop selection', async () => {
    const { controller, transport, store } = setup()
    await controller.playTracks([song('first'), song('second')], 0)
    const held = deferred()
    transport.queuePlay(held.promise)
    const command = controller.transfer(
      { type: 'control', action: 'next', generation: 1 },
      new AbortController().signal
    )
    const cancelled = expect(command).rejects.toThrow()
    await flushPromises()
    expect(transport.playCalls).toBe(2)
    await controller.playTracks([song('replacement')], 0)
    held.resolve()
    await cancelled
    expect(store.playback.current?.id).toBe('replacement')
    expect(store.playback.error).toBe('')
  })

  it('does not commit or replay audio when a phone transfer fails to decode', async () => {
    const remote = song('jf_0123456789abcdef0123456789abcdef_a1_f1', {
      jellyfinAudio: { durationMs: 246000, transcodes: true },
    })
    const { controller, bridge, transport } = setup(playbackStore([remote]))
    await controller.playTracks([remote], 0)
    transport.queuePlay(Promise.reject(new Error('media')))
    await expect(
      controller.transfer(
        {
          type: 'receiveTransfer',
          generation: 3,
          trackIds: [remote.id, remote.id],
          durationMs: 246000,
          positionMs: 103271,
        },
        new AbortController().signal
      )
    ).rejects.toThrow()
    expect((await bridge.getSnapshot()).context.trackIds).toEqual([remote.id])
    expect(transport.playCalls).toBe(2)
    expect(bridge.commands.at(-1)?.type).toBe('rejectTransition')
  })

  it('starts playback while a continuation is held and extends only the committed context', async () => {
    for (const replacement of ['keep', 'replace', 'pause', 'expire'] as const) {
      for (const kind of ['local', 'jellyfin'] as const) {
        const bridge = new FakePlaybackBridge()
        const transport = new FakeAudioTransport()
        const store = playbackStore()
        const held = deferred()
        const source =
          kind === 'local'
            ? { kind, query: { q: 'live', sort: 'default', direction: 'asc' } as const, revision: 5 }
            : {
                kind,
                query: {
                  library: 'a1',
                  sourceId: 'jf_aa10aa10aa10aa10_a1',
                  kind: 'tracks',
                  album: '',
                  artist: '',
                  search: 'live',
                } as const,
              }
        const prefix = kind === 'local' ? '' : 'jf_aa10aa10aa10aa10_a1_'
        const first = song(prefix + 'a1')
        const next = song(prefix + 'a2')
        const read = vi.fn<typeof readCatalogContinuation>(async () => {
          await held.promise
          return { state: 'page', songs: [next] }
        })
        const controller = createPlaybackController(
          store,
          transport,
          async (track) => new URL(track.path, 'http://127.0.0.1:49152').href,
          bridge,
          {
            readContinuation: read,
          }
        )
        await controller.playSelection(() => ({
          songs: [first],
          index: 0,
          continuation: captureCatalogContinuation(source, 2, 0, [first]),
        }))
        expect(transport.loadedSongId).toBe(first.id)
        expect(store.playback.isPaused).toBe(false)
        expect(read).toHaveBeenCalledTimes(1)
        const advancing = controller.nextSong()
        await flushPromises()
        expect(transport.loadedSongId).toBe(first.id)

        if (replacement === 'replace') await controller.playTracks([song('new-track')], 0)
        if (replacement === 'pause') await controller.pauseSong()
        if (replacement === 'expire') controller.invalidateRemoteMetadata(true)
        held.resolve()
        await advancing
        await flushPromises()

        if (replacement === 'keep' || (replacement === 'expire' && kind === 'local')) {
          expect(transport.loadedSongId).toBe(next.id)
          expect(bridge.commands.filter((command) => command.type === 'extendContext')).toHaveLength(1)
        } else {
          expect(bridge.commands.filter((command) => command.type === 'extendContext')).toHaveLength(0)
          expect((await bridge.getSnapshot()).context.trackIds).not.toContain(next.id)
          if (replacement === 'replace') expect(transport.loadedSongId).toBe('new-track')
          if (replacement === 'pause') expect(store.playback.isPaused).toBe(true)
        }
      }
    }
  })

  it('queues one Listen selection as one undoable edit, including repeat occurrences', async () => {
    const { controller, store, bridge } = setup()
    await controller.initialize()
    const a = song('a'),
      b = song('b')
    await controller.enqueueSong([a, b, a])
    expect(bridge.commands.filter((command) => command.type === 'enqueue')).toHaveLength(1)
    expect(store.playback.queue.map((entry) => entry.track.id)).toEqual(['a', 'b', 'a'])
    expect(new Set(store.playback.queue.map((entry) => entry.entryId)).size).toBe(3)
    await controller.undoQueueEdit()
    expect(store.playback.queue).toEqual([])
  })

  it('projects every committed queue occurrence across overlapping adds and duplicate tracks', async () => {
    for (const count of [2, 3, 8]) {
      for (const distinctTracks of [1, 2, count]) {
        const { bridge, controller, store } = setup()
        const tracks = Array.from({ length: count }, (_, index) => song(`track-${index % distinctTracks}`))
        await Promise.all(tracks.map((track) => controller.enqueueSong(track)))
        const native = (await bridge.getSnapshot()).queue
        expect(native).toHaveLength(count)
        expect(store.playback.queue.map(({ entryId, track }) => ({ entryId, trackId: track.id }))).toEqual(native)
        expect(new Set(native.map(({ entryId }) => entryId)).size).toBe(count)
      }
    }
  })

  it('can play Previous for any retained queued occurrence after restoring without autoplay', async () => {
    for (const occurrences of [1, 2, 6]) {
      const snapshot = emptySnapshot()
      snapshot.status = 'paused'
      snapshot.current = { queueEntryId: 'current', trackId: 'current' }
      snapshot.history = Array.from({ length: occurrences }, (_, index) => ({
        queueEntryId: `history-${index}`,
        trackId: `queued-${index % 2}`,
      }))
      const bridge = new FakePlaybackBridge(snapshot)
      const store = playbackStore()
      const transport = new FakeAudioTransport()
      const controller = createPlaybackController(store, transport, async (track) => track.path, bridge, {
        metadata: new PlaybackMetadata(async (ids) => ids.map((id) => song(id))),
      })
      await controller.initialize()
      expect(transport.playCalls).toBe(0)
      for (const selection of [...snapshot.history].reverse()) {
        await controller.prevSong()
        expect(store.playback.current?.id).toBe(selection.trackId)
        expect(transport.loadedSongId).toBe(selection.trackId)
        await flushPromises()
      }
    }
  })

  it('keeps a selection through device discovery but cancels it when output changes', async () => {
    for (const selected of [null, 'phone']) {
      const store: ReturnType<typeof playbackStore> & { output?: { selected: string | null } } = playbackStore()
      const { controller, transport } = setup(store)
      await controller.initialize()
      const gate = deferred()
      const pending = controller.playSelection(async () => {
        await gate.promise
        return { songs: [song('queued')], index: 0 }
      })
      store.output = { selected }
      gate.resolve()
      await pending
      expect(transport.playCalls).toBe(selected ? 0 : 1)
    }
  })

  it('keeps rapid track choices responsive and applies the latest queued selection', async () => {
    const first = song('first')
    const second = song('second')
    const latest = song('latest')
    const { bridge, controller, store, transport } = setup()
    const firstPlay = deferred()
    transport.queuePlay(firstPlay.promise)
    await controller.initialize()

    const firstRequest = controller.playTracks([first], 0)
    await flushPromises()
    const supersededRequest = controller.playTracks([second], 0)
    const latestRequest = controller.playTracks([latest], 0)

    await expect(supersededRequest).resolves.toBeUndefined()
    await latestRequest
    firstPlay.resolve()
    await firstRequest

    expect(store.playback.current?.id).toBe('latest')
    expect(bridge.commands.map((command) => command.type)).toContain('cancelTransition')
    expect(store.playback.context.map((track) => track.id)).toEqual(['latest'])
    expect(transport.loadedSources.map(({ songId }) => songId)).toEqual(['first', 'latest'])
    expect(bridge.commands.filter((command) => command.type === 'replaceContext')).toEqual([
      { type: 'replaceContext', autoplay: true, startIndex: 0, trackIds: ['first'] },
      { type: 'replaceContext', autoplay: true, startIndex: 0, trackIds: ['latest'] },
    ])
  })

  it('only publishes the latest choice for every order of deferred collections and stale failures', async () => {
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]
    for (const order of orders) {
      for (const failureMask of [0, 1, 2, 3]) {
        const { bridge, controller, store, transport } = setup()
        await controller.initialize()
        const songs = [song('first'), song('second'), song('latest')]
        const gates = songs.map(() => deferred())
        const signals: AbortSignal[] = []
        const requests = songs.map((current, index) =>
          controller.playSelection(async (signal) => {
            signals.push(signal)
            await gates[index].promise
            if (failureMask & (1 << index)) throw new Error('stale request')
            return { songs: [current], index: 0, source: { kind: 'album', label: current.album } }
          })
        )
        expect(signals.map((signal) => signal.aborted)).toEqual([true, true, false])
        for (const index of order) {
          gates[index].resolve()
          await requests[index]
        }
        expect(transport.loadedSources.map((item) => item.songId)).toEqual(['latest'])
        expect(playbackSong(store.playback.current)).toBe(songs[2])
        expect(bridge.commands.map((command) => command.type)).toEqual(['replaceContext', 'commitTransition'])
      }
    }
  })

  it('starts a newer track before older media authorization settles', async () => {
    for (const fail of [false, true]) {
      const unavailable = deferred()
      const bridge = new FakePlaybackBridge()
      const transport = new FakeAudioTransport()
      const store = playbackStore()
      const controller = createPlaybackController(
        store,
        transport,
        async (track) => {
          if (track.id === 'slow') {
            await unavailable.promise
            if (fail) throw new Error('old authorization')
          }
          return track.path
        },
        bridge
      )
      const older = controller.playTracks([song('slow')], 0)
      await flushPromises()
      await controller.playTracks([song('fast')], 0)
      expect(transport.loadedSongId).toBe('fast')
      unavailable.resolve()
      await older
      expect(store.playback.current?.id).toBe('fast')
      expect(store.playback.error).toBe('')
      expect(bridge.commands.map((command) => command.type)).toEqual(['replaceContext', 'commitTransition'])
    }
  })

  it('commits track metadata, context, and source as one playback view', async () => {
    const first = song('first', {
      album: 'Book Of Roses',
      artist: 'Andreas Vollenweider',
      title: 'Morning At Boma Park',
      visualsPath: '/art/book-of-roses.jpeg',
    })
    const second = song('second', {
      album: 'Amarantine',
      artist: 'Enya',
      title: "It's In The Rain",
      visualsPath: '',
    })
    const firstSource = { kind: 'album' as const, label: 'Book Of Roses' }
    const secondSource = { kind: 'collection' as const, label: 'Recently Played' }
    const { controller, store, transport } = setup()
    await controller.initialize()
    await controller.playTracks([first], 0, firstSource)

    const cleanup = bindPlaybackEvents(store, transport, controller)
    const secondPlay = deferred()
    transport.queuePlay(secondPlay.promise)
    const request = controller.playTracks([second], 0, secondSource)
    await flushPromises()

    expect(store.playback).toMatchObject({
      context: [readyPlaybackTrack(first)],
      current: readyPlaybackTrack(first),
      source: firstSource,
    })

    transport.duration = 192.733
    transport.currentTime = 8
    transport.emit('durationchange')
    transport.emit('timeupdate')
    transport.emit('pause')
    expect(store.playback).toMatchObject({
      current: readyPlaybackTrack(first),
      currentTime: 0,
      duration: 0,
      isPaused: false,
    })
    secondPlay.resolve()
    await request

    expect(store.playback).toMatchObject({
      context: [readyPlaybackTrack(second)],
      current: readyPlaybackTrack(second),
      source: secondSource,
      duration: 192.733,
    })
    expect(playbackSong(store.playback.current)).toMatchObject({
      album: 'Amarantine',
      artist: 'Enya',
      title: "It's In The Rain",
      visualsPath: '',
    })
    cleanup()
  })

  it('hydrates restored metadata without opening media until playback is requested', async () => {
    const snapshot = emptySnapshot()
    snapshot.context = { cursor: 1, order: [0, 1], trackIds: ['one', 'two'] }
    snapshot.current = {
      contextIndex: 1,
      queueEntryId: null,
      resumeContextIndex: null,
      trackId: 'two',
    }
    snapshot.durationMs = 180_000
    snapshot.positionMs = 42_000
    snapshot.queue = [
      { entryId: 'queued-bonus', trackId: 'bonus' },
      { entryId: 'queued-bonus-again', trackId: 'bonus' },
    ]
    snapshot.revision = 7
    snapshot.status = 'paused'
    const store = playbackStore()
    const bridge = new FakePlaybackBridge(snapshot)
    const transport = new FakeAudioTransport()
    const resolvedIds: string[][] = []
    const controller = createPlaybackController(store, transport, async (track) => `asset:${track.path}`, bridge, {
      metadata: new PlaybackMetadata(async (trackIds) => {
        resolvedIds.push(trackIds)
        return trackIds.map((trackId) => song(trackId))
      }),
    })

    await controller.initialize()

    expect(resolvedIds).toEqual([['one', 'two', 'bonus']])
    expect(store.playback.context.map((track) => track.id)).toEqual(['one', 'two'])
    expect(store.playback.queue).toEqual([
      queueItem('queued-bonus', song('bonus')),
      queueItem('queued-bonus-again', song('bonus')),
    ])
    expect(store.playback.current?.id).toBe('two')
    expect(store.playback.currentTime).toBe(42)
    expect(store.playback.isPaused).toBe(true)
    expect(transport.loadedSongId).toBeUndefined()
    expect(transport.currentTime).toBe(0)
    expect(transport.playCalls).toBe(0)

    await controller.resumeSong()

    expect(transport.loadedSongId).toBe('two')
    expect(transport.currentTime).toBe(42)
    expect(transport.playCalls).toBe(1)
    expect(store.playback.isPaused).toBe(false)
  })

  it('lets a new local selection supersede a pending restored remote occurrence without changing queue order', async () => {
    for (let seed = 0; seed < 24; seed += 1) {
      const binding = seed % 2 ? '0123456789abcdef0123456789abcdef' : '0123456789abcdef'
      const remote = song(`jf_${binding}_a1_aa`, { title: 'Same title' })
      const local = song('aa', { title: 'Same title' })
      const latest = song(`latest-${seed}`)
      const snapshot = emptySnapshot()
      snapshot.current = { trackId: seed % 3 ? local.id : remote.id }
      snapshot.positionMs = seed * 1000
      snapshot.status = 'paused'
      snapshot.queue = [remote, ...(seed % 2 ? [local, remote] : [remote, local])].map((track, index) => ({
        entryId: `occurrence-${index}`,
        trackId: track.id,
      }))
      const bridge = new FakePlaybackBridge(snapshot)
      const store = playbackStore()
      const transport = new FakeAudioTransport()
      const request = deferred()
      const lookupRemote = vi.fn(async () => {
        await request.promise
        return [remote]
      })
      const lookupLocal = vi.fn(async () => [local])
      const controller = createPlaybackController(store, transport, async (track) => track.path, bridge, {
        metadata: new PlaybackMetadata(lookupLocal, lookupRemote),
      })

      await controller.initialize()
      expect(lookupLocal).toHaveBeenCalledExactlyOnceWith([local.id])
      expect(lookupRemote).toHaveBeenCalledExactlyOnceWith([remote.id])
      expect(store.playback.current).toMatchObject({ id: snapshot.current.trackId })
      expect(store.playback.currentTime).toBe(seed)
      expect(store.playback.isPaused).toBe(true)
      expect(transport.playCalls).toBe(0)
      const pendingNext = controller.nextSong()
      await flushPromises()

      await controller.playTracks([latest], 0)
      expect(transport.loadedSources.map(({ songId }) => songId)).toEqual([latest.id])
      expect(store.playback.current?.id).toBe(latest.id)
      store.playback.currentTime = 8

      request.resolve()
      await pendingNext
      await flushPromises()
      expect(store.playback.current?.id).toBe(latest.id)
      expect(store.playback.currentTime).toBe(8)
      expect(store.playback.queue.map(({ entryId, track }) => ({ entryId, trackId: track.id }))).toEqual(snapshot.queue)
      expect((await bridge.getSnapshot()).queue).toEqual(snapshot.queue)
      expect(lookupRemote).toHaveBeenCalledTimes(1)
    }
  })

  it('retains unavailable remote entries and discards metadata fetched before a session change', async () => {
    const remote = song('jf_0123456789abcdef0123456789abcdef_a1_aa', { title: 'Private title' })
    const snapshot = emptySnapshot()
    snapshot.current = { trackId: remote.id }
    snapshot.status = 'paused'
    snapshot.queue = [
      { entryId: 'first', trackId: remote.id },
      { entryId: 'second', trackId: remote.id },
    ]
    const bridge = new FakePlaybackBridge(snapshot)
    const store = playbackStore()
    const transport = new FakeAudioTransport()
    const request = deferred()
    const resolveRemote = vi
      .fn()
      .mockImplementationOnce(async () => {
        await request.promise
        return [remote]
      })
      .mockRejectedValueOnce({ code: 'disconnected' })
      .mockResolvedValueOnce([remote])
    const controller = createPlaybackController(
      store,
      transport,
      async (track) => new URL(track.path, 'http://127.0.0.1:49152').href,
      bridge,
      {
        metadata: new PlaybackMetadata(async () => [], resolveRemote),
      }
    )

    await controller.initialize()
    controller.invalidateRemoteMetadata()
    controller.refreshVisibleMetadata()
    await flushPromises()
    request.resolve()
    await flushPromises()
    expect(store.playback.current).toEqual({ id: remote.id, state: 'unavailable', reason: 'signIn' })
    expect(store.playback.queue.map((row) => row.track.state)).toEqual(['unavailable', 'unavailable'])
    expect((await bridge.getSnapshot()).queue).toEqual(snapshot.queue)

    await controller.resumeSong()
    expect(playbackSong(store.playback.current)).toBe(remote)
    expect(transport.loadedSongId).toBe(remote.id)
    expect((await bridge.getSnapshot()).queue).toEqual(snapshot.queue)
  })

  it.each([31, 32, 33, 100, 1000])(
    'bounds initial hydration and only resolves displayed rows in a queue of %i',
    async (count) => {
      const active = 'jf_0123456789abcdef0123456789abcdef_a1_aa'
      const snapshot = emptySnapshot()
      snapshot.current = { trackId: active }
      snapshot.status = 'paused'
      snapshot.queue = Array.from({ length: count }, (_, index) => ({
        entryId: `entry-${index}`,
        trackId: `jf_0123456789abcdef0123456789abcdef_a1_${(256 + index).toString(16)}`,
      }))
      const store = playbackStore()
      const lookupRemote = vi.fn(async (ids: string[]) => ids.map((id) => song(id)))
      const local = vi.fn(async () => [])
      const controller = createPlaybackController(
        store,
        new FakeAudioTransport(),
        async (track) => track.path,
        new FakePlaybackBridge(snapshot),
        { metadata: new PlaybackMetadata(local, lookupRemote) }
      )

      await controller.initialize()
      await flushPromises()
      expect(local).not.toHaveBeenCalled()
      expect(lookupRemote).toHaveBeenCalledExactlyOnceWith([
        active,
        ...snapshot.queue.slice(0, 31).map((row) => row.trackId),
      ])
      expect(store.playback.queue).toHaveLength(count)
      expect(store.playback.queue.filter((row) => row.track.state === 'ready')).toHaveLength(31)
      const shown = Math.min(100, count)
      await Promise.all([controller.loadQueueThrough(shown - 1), controller.loadQueueThrough(shown - 1)])
      const batches = lookupRemote.mock.calls.map(([ids]) => ids)
      expect(batches.every((ids) => ids.length <= 32)).toBe(true)
      expect(batches.flat()).toEqual([active, ...snapshot.queue.slice(0, shown).map((row) => row.trackId)])
      expect(store.playback.queue.filter((row) => row.track.state === 'ready')).toHaveLength(shown)
      if (count > shown) expect(store.playback.queue[shown].track.state).toBe('unresolved')
      expect(store.playback.isPaused).toBe(true)
    }
  )

  it('mirrors persistent playback modes and applies user changes to the transport', async () => {
    const snapshot = emptySnapshot()
    snapshot.muted = true
    snapshot.repeatMode = 'all'
    snapshot.shuffle = { enabled: true, seed: 42 }
    snapshot.volumePercent = 37
    const store = playbackStore()
    const bridge = new FakePlaybackBridge(snapshot)
    const transport = new FakeAudioTransport()
    const controller = createPlaybackController(store, transport, async (track) => track.path, bridge)

    await controller.initialize()

    expect(store.playback).toMatchObject({
      muted: true,
      repeatMode: 'all',
      shuffleEnabled: true,
      shuffleSeed: 42,
      volumePercent: 37,
    })
    expect(transport.muted).toBe(true)
    expect(transport.volume).toBe(0.37)

    await controller.setMuted(false)
    await controller.setVolumePercent(64)
    await controller.setRepeatMode('one')
    await controller.setShuffleEnabled(false)

    expect(store.playback).toMatchObject({
      muted: false,
      repeatMode: 'one',
      shuffleEnabled: false,
      shuffleSeed: 42,
      volumePercent: 64,
    })
    expect(transport.muted).toBe(false)
    expect(transport.volume).toBe(0.64)
    expect(bridge.commands.slice(-4)).toEqual([
      { type: 'setVolume', muted: false, volumePercent: 37 },
      { type: 'setVolume', muted: false, volumePercent: 64 },
      { type: 'setRepeat', repeatMode: 'one' },
      { type: 'setShuffle', enabled: false, seed: 42 },
    ])
  })

  it('previews volume synchronously and commits once without losing a newer drag', async () => {
    const { controller, store, bridge, transport } = setup()
    await controller.initialize()
    for (let n = 99; n >= 80; n--) {
      void controller.setVolumePercent(n, 'preview')
      expect(transport.volume).toBe(n / 100)
    }
    expect(bridge.commands).toHaveLength(0)
    await controller.setVolumePercent(80, 'flush')
    await controller.setVolumePercent(80, 'flush')
    expect(bridge.commands).toEqual([{ type: 'setVolume', muted: false, volumePercent: 80 }])
    const held = deferred()
    const dispatch = bridge.dispatch.bind(bridge)
    vi.spyOn(bridge, 'dispatch').mockImplementationOnce(async (command) => {
      const snapshot = await dispatch(command)
      await held.promise
      return snapshot
    })
    const saving = controller.setVolumePercent(70)
    await flushPromises()
    await controller.setVolumePercent(0, 'preview')
    held.resolve()
    await saving
    expect(store.playback.volumePercent).toBe(0)
    expect(transport.muted).toBe(true)
    vi.mocked(bridge.dispatch).mockRejectedValueOnce(new Error('save'))
    await controller.setVolumePercent(0, 'flush')
    expect(transport.volume).toBe(0.7)
    expect(transport.muted).toBe(false)
    expect(store.playback.error).toContain('Volume')
  })

  it('restores a large local context with only its playback window and keeps the reactive object', async () => {
    const snapshot = emptySnapshot()
    const ids = Array.from({ length: 10000 }, (_, i) => String(i))
    snapshot.context = { trackIds: ids, order: ids.map((_, i) => i), cursor: 0 }
    snapshot.current = { trackId: '0', contextIndex: 0 }
    snapshot.status = 'paused'
    const store = playbackStore()
    const view = store.playback
    const resolve = vi.fn(async (keys: string[]) => keys.map((key) => song(key)))
    const controller = createPlaybackController(
      store,
      new FakeAudioTransport(),
      async (track) => track.id,
      new FakePlaybackBridge(snapshot),
      { metadata: new PlaybackMetadata(resolve) }
    )
    await controller.initialize()
    expect(resolve).toHaveBeenCalledExactlyOnceWith(ids.slice(0, 11))
    expect(store.playback).toBe(view)
    expect(view.context).toHaveLength(10000)
    expect(view.context[11].state).toBe('unresolved')
    await controller.playContextTrack(9999)
    expect(view.current?.id).toBe('9999')
  })

  it.each([
    ['nextSong', '0'],
    ['prevSong', '49'],
  ] as const)('loads the right end for %s on restore without a current track', async (action, expected) => {
    const snapshot = emptySnapshot()
    const ids = Array.from({ length: 50 }, (_, i) => String(i))
    snapshot.context = { trackIds: ids, order: ids.map((_, i) => i), cursor: null }
    const store = playbackStore()
    const controller = createPlaybackController(
      store,
      new FakeAudioTransport(),
      async (track) => track.id,
      new FakePlaybackBridge(snapshot),
      { metadata: new PlaybackMetadata(async (keys) => keys.map((key) => song(key))) }
    )
    await controller.initialize()
    expect(store.playback.current).toBeUndefined()
    expect(store.playback.context[49].state).toBe('unresolved')
    await controller[action]()
    expect(store.playback.current?.id).toBe(expected)
    expect(store.playback.context).toHaveLength(50)
  })

  it('mutes at zero volume and unmutes when the volume is raised', async () => {
    const { controller, store, transport } = setup()
    await controller.initialize()

    await controller.setVolumePercent(0)
    expect(store.playback.muted).toBe(true)
    expect(transport.muted).toBe(true)
    expect(transport.volume).toBe(0)

    await controller.setVolumePercent(25)
    expect(store.playback.muted).toBe(false)
    expect(transport.muted).toBe(false)
    expect(transport.volume).toBe(0.25)
  })

  it('retains the failed choice across volume changes and retries that track with its original context', async () => {
    const current = song('first')
    const missing = song('missing')
    const after = song('after')
    const transport = new FakeAudioTransport()
    const store = playbackStore()
    let unavailable = true
    const controller = createPlaybackController(
      store,
      transport,
      async (track) => {
        if (track === missing && unavailable) throw new PlaybackFailure('file')
        return track.path
      },
      new FakePlaybackBridge()
    )
    await controller.initialize()
    await controller.playTracks([current], 0)
    await expect(controller.playTracks([missing, after], 0)).rejects.toThrow()
    expect(store.playback.current?.id).toBe(current.id)
    expect(store.playback.isPaused).toBe(false)
    await controller.setVolumePercent(31)
    expect(store.playback.issue).toMatchObject({ trackId: missing.id, reason: 'file' })
    unavailable = false
    await controller.retryPlayback()
    expect(store.playback.current?.id).toBe(missing.id)
    expect(store.playback.issue).toBeUndefined()
    await controller.nextSong()
    expect(store.playback.current?.id).toBe(after.id)
  })

  it('reports a generic unavailable error when a restored source cannot be authorized', async () => {
    const snapshot = emptySnapshot()
    snapshot.context = { cursor: 0, order: [0], trackIds: ['missing'] }
    snapshot.current = {
      contextIndex: 0,
      queueEntryId: null,
      resumeContextIndex: null,
      trackId: 'missing',
    }
    snapshot.status = 'paused'
    const store = playbackStore()
    const bridge = new FakePlaybackBridge(snapshot)
    const controller = createPlaybackController(
      store,
      new FakeAudioTransport(),
      async () => {
        throw new Error('/private/path/missing.flac')
      },
      bridge,
      { metadata: new PlaybackMetadata(async (trackIds) => trackIds.map((trackId) => song(trackId))) }
    )

    await controller.initialize()
    await expect(controller.resumeSong()).rejects.toThrow(PLAYBACK_ERROR_MESSAGE)

    expect(store.playback.error).toBe(PLAYBACK_ERROR_MESSAGE)
    expect(bridge.commands.at(-1)).toEqual({ type: 'reportError', code: 'unavailable', recoverable: true })
  })

  it('gives an actionable error when macOS folder access must be reconnected', async () => {
    const snapshot = emptySnapshot()
    snapshot.context = { cursor: 0, order: [0], trackIds: ['protected'] }
    snapshot.current = {
      contextIndex: 0,
      queueEntryId: null,
      resumeContextIndex: null,
      trackId: 'protected',
    }
    snapshot.status = 'paused'
    const store = playbackStore()
    const controller = createPlaybackController(
      store,
      new FakeAudioTransport(),
      async () => {
        throw new PlaybackFailure('folder')
      },
      new FakePlaybackBridge(snapshot),
      { metadata: new PlaybackMetadata(async (trackIds) => trackIds.map((trackId) => song(trackId))) }
    )

    await controller.initialize()
    await expect(controller.resumeSong()).rejects.toThrow(PLAYBACK_ERROR_MESSAGE)

    expect(store.playback.issue?.reason).toBe('folder')
  })

  it('surfaces a generic warning when playback durability is degraded', async () => {
    const snapshot = emptySnapshot()
    snapshot.persistenceWarning = true
    const store = playbackStore()
    const controller = createPlaybackController(
      store,
      new FakeAudioTransport(),
      async (track) => track.path,
      new FakePlaybackBridge(snapshot),
      { metadata: new PlaybackMetadata(async () => []) }
    )

    await controller.initialize()

    expect(store.playback.error).toBe(PLAYBACK_PERSISTENCE_WARNING_MESSAGE)
  })

  it('commits exactly one duplicate queue entry after playback succeeds', async () => {
    const first = song('duplicate')
    const second = song('duplicate')
    const { bridge, controller, store, transport } = setup()
    await controller.initialize()
    await controller.enqueueSong(first)
    await controller.enqueueSong(second)

    await controller.nextSong()

    expect(transport.loadedSources).toEqual([{ songId: 'duplicate', source: 'asset:/music/duplicate.flac' }])
    expect(store.playback.queue).toEqual([queueItem('entry-2', second)])
    expect(playbackSong(store.playback.current)).toEqual(first)
    expect((await bridge.getSnapshot()).current?.queueEntryId).toBe('entry-1')
    expect(bridge.commands.at(-1)).toEqual({ type: 'commitTransition' })
  })

  it('moves, removes, and clears duplicate queue entries by stable identity', async () => {
    const duplicate = song('duplicate')
    const other = song('other')
    const { bridge, controller, store } = setup()
    await controller.initialize()
    await controller.enqueueSong(duplicate)
    await controller.enqueueSong(duplicate)
    await controller.enqueueSong(other)

    await controller.moveQueuedSong('entry-3', 'entry-1')
    expect(store.playback.queue.map((entry) => entry.entryId)).toEqual(['entry-3', 'entry-1', 'entry-2'])

    await controller.removeQueuedSong('entry-1')
    expect(store.playback.queue).toEqual([queueItem('entry-3', other), queueItem('entry-2', duplicate)])

    await controller.clearUpcoming()
    expect(store.playback.queue).toEqual([])
    expect(bridge.commands.slice(-3)).toEqual([
      { type: 'moveQueueEntry', entryId: 'entry-3', beforeEntryId: 'entry-1' },
      { type: 'removeQueueEntry', entryId: 'entry-1' },
      { type: 'clearUpcoming' },
    ])
  })

  it('undoes one queue edit with duplicate identity and metadata intact', async () => {
    const duplicate = song('duplicate')
    const other = song('other')
    const { bridge, controller, store } = setup()
    await controller.initialize()
    await controller.enqueueSong(duplicate)
    await controller.enqueueSong(duplicate)
    await controller.enqueueSong(other)

    await controller.clearUpcoming()
    expect(store.playback.queue).toEqual([])
    expect(store.playback.canUndoQueueEdit).toBe(true)

    await controller.undoQueueEdit()

    expect(store.playback.queue).toEqual([
      queueItem('entry-1', duplicate),
      queueItem('entry-2', duplicate),
      queueItem('entry-3', other),
    ])
    expect(store.playback.canUndoQueueEdit).toBe(false)
    expect(bridge.commands.at(-1)).toEqual({ type: 'undoQueueEdit' })
  })

  it('discards queue undo when clearing all playback state', async () => {
    const { bridge, controller, store } = setup(playbackStore([song('context')]))
    await controller.initialize()
    await controller.enqueueSong(song('queued'))

    await controller.clearPlayback()

    expect(store.playback.queue).toEqual([])
    expect(store.playback.context).toEqual([])
    expect(store.playback.canUndoQueueEdit).toBe(false)
    expect(bridge.commands.slice(-3)).toEqual([
      { type: 'replaceContext', autoplay: false, startIndex: 0, trackIds: [] },
      { type: 'clearUpcoming' },
      { type: 'discardQueueUndo' },
    ])
  })

  it('does not optimistically change the queue when a native edit fails', async () => {
    const queued = song('queued')
    const { bridge, controller, store } = setup()
    await controller.initialize()
    await controller.enqueueSong(queued)
    const dispatch = bridge.dispatch.bind(bridge)
    vi.spyOn(bridge, 'dispatch').mockImplementation(async (command) => {
      if (command.type === 'removeQueueEntry') throw new Error('native mutation failed')
      return dispatch(command)
    })

    await expect(controller.removeQueuedSong('entry-1')).rejects.toThrow('native mutation failed')

    expect(store.playback.queue).toEqual([queueItem('entry-1', queued)])
  })

  it('rolls back a failed queue transition and restores the previous current song', async () => {
    const current = song('current')
    const queued = song('queued')
    const { bridge, controller, store, transport } = setup(playbackStore([current]))
    await controller.initialize()
    await controller.playSong(current, 0)
    await controller.enqueueSong(queued)
    transport.queuePlay(Promise.reject(new Error('path-bearing browser error')))

    await expect(controller.nextSong()).rejects.toThrow(PLAYBACK_ERROR_MESSAGE)

    expect(store.playback.queue).toEqual([queueItem('entry-1', queued)])
    expect(playbackSong(store.playback.current)).toBe(current)
    expect(store.playback.error).toBe(PLAYBACK_ERROR_MESSAGE)
    expect(store.playback.isPaused).toBe(true)
    expect(bridge.commands.at(-1)).toEqual({ type: 'rejectTransition', code: 'decoder', recoverable: true })
    expect(transport.loadedSongId).toBe('current')
  })

  it('rolls back a transition when native source authorization rejects the next track', async () => {
    const current = song('current')
    const queued = song('blocked')
    const store = playbackStore([current])
    const bridge = new FakePlaybackBridge()
    const transport = new FakeAudioTransport()
    const controller = createPlaybackController(
      store,
      transport,
      async (track) => {
        if (track.id === queued.id) throw new Error('path-bearing authorization error')
        return `asset:${track.path}`
      },
      bridge,
      { createQueueId: () => 'blocked-entry' }
    )
    await controller.initialize()
    await controller.playSong(current, 0)
    await controller.enqueueSong(queued)

    await expect(controller.nextSong()).rejects.toThrow(PLAYBACK_ERROR_MESSAGE)

    expect(store.playback.queue).toEqual([queueItem('blocked-entry', queued)])
    expect(playbackSong(store.playback.current)).toBe(current)
    expect(store.playback.error).toBe(PLAYBACK_ERROR_MESSAGE)
    expect(bridge.commands.at(-1)).toEqual({ type: 'rejectTransition', code: 'unavailable', recoverable: true })
    expect(transport.loadedSongId).toBe('current')
  })

  it('starts the first playlist track when next is pressed before playback begins', async () => {
    const first = song('first')
    const { controller, store } = setup(playbackStore([first]))
    await controller.initialize()

    await controller.nextSong()

    expect(playbackSong(store.playback.current)).toBe(first)
    expect(store.playback.isPaused).toBe(false)
  })

  it('restarts the current transport after ten seconds without loading another track', async () => {
    const tracks = [song('one'), song('two')]
    const { controller, store, transport } = setup(playbackStore(tracks))
    await controller.initialize()
    await controller.playSong(tracks[1], 1)
    transport.duration = 60
    await controller.seekSong(10.1)
    const loadCount = transport.loadedSources.length

    await controller.prevSong()

    expect(transport.currentTime).toBe(0)
    expect(store.playback.currentTime).toBe(0)
    expect(transport.loadedSources).toHaveLength(loadCount)
  })

  it.each([true, false])('seeks on the original timeline with byte-range support %s', async (seekable) => {
    const remote = {
      ...song('jf_abcdabcdabcdabcd_a1_f1'),
      jellyfinAudio: { durationMs: 90_000, transcodes: !seekable },
    }
    const { controller, store, transport, bridge } = setup(playbackStore([remote]))
    transport.seekable = seekable
    await controller.initialize()
    await controller.playSong(remote, 0)
    await controller.seekSong(54.2)
    expect(store.playback.currentTime).toBe(54.2)
    expect(store.playback.duration).toBe(90)
    expect((await bridge.getSnapshot()).positionMs).toBe(54_200)
    expect(transport.loadedSources).toHaveLength(seekable ? 1 : 2)
    if (!seekable) {
      expect(new URL(transport.loadedSources.at(-1)!.source).searchParams.get('startMs')).toBe('54200')
    }
    await controller.prevSong()
    expect(store.playback.currentTime).toBe(0)
    expect(transport.currentTime).toBe(0)
  })

  it('restarts progressive Jellyfin audio even when WebKit reports the range as seekable', async () => {
    const remote = song('jf_abcdabcdabcdabcd_a1_f1', {
      jellyfinAudio: { durationMs: 90_000, transcodes: true },
    })
    const { controller, store, transport } = setup(playbackStore([remote]))
    transport.seekable = true
    await controller.initialize()
    await controller.playSong(remote, 0)
    for (const target of [30, 15, 88.2]) {
      await controller.seekSong(target)
      expect(store.playback.currentTime).toBe(target)
      expect(new URL(transport.loadedSources.at(-1)!.source).searchParams.get('startMs')).toBe(
        String(Math.min(Math.round(target * 1000), 85_000))
      )
    }
    expect(transport.loadedSources).toHaveLength(4)
    await controller.seekSong(87)
    expect(transport.loadedSources).toHaveLength(4)
    expect(store.playback.currentTime).toBe(87)
  })

  it.each([
    [3, 2.4, '0'],
    [90, 88.2, '85000'],
  ])(
    'seeks within the addressable tail of a %s-second Jellyfin track while paused',
    async (duration, target, startMs) => {
      const remote = song('jf_abcdabcdabcdabcd_a1_f1', {
        jellyfinAudio: { durationMs: duration * 1000, transcodes: true },
      })
      const { controller, store, transport, bridge } = setup(playbackStore([remote]))
      transport.seekable = false
      await controller.initialize()
      await controller.playSong(remote, 0)
      await controller.pauseSong()
      const playCount = transport.playCalls
      await controller.seekSong(target)
      expect(new URL(transport.loadedSources.at(-1)!.source).searchParams.get('startMs')).toBe(startMs)
      expect(transport.currentTime).toBe(target)
      expect(store.playback.currentTime).toBe(target)
      expect((await bridge.getSnapshot()).positionMs).toBe(Math.round(target * 1000))
      expect(transport.playCalls).toBe(playCount)
      expect(store.playback.isPaused).toBe(true)
    }
  )
})

describe('playback event bindings', () => {
  it('catches ended-transition rejection without losing the queue head', async () => {
    const current = song('current')
    const queued = song('unplayable')
    const { controller, store, transport } = setup(playbackStore([current]))
    await controller.initialize()
    await controller.playSong(current, 0)
    await controller.enqueueSong(queued)
    transport.queuePlay(Promise.reject(new Error('decoder failure')))
    const cleanup = bindPlaybackEvents(store, transport, controller)

    transport.emit('ended')
    await flushPromises()

    expect(store.playback.queue).toEqual([queueItem('entry-1', queued)])
    expect(store.playback.error).toBe(PLAYBACK_ERROR_MESSAGE)
    cleanup()
  })

  it('does not double-consume a queue head on rapid ended events', async () => {
    const current = song('current')
    const first = song('first')
    const second = song('second')
    const { controller, store, transport } = setup(playbackStore([current]))
    await controller.initialize()
    await controller.playSong(current, 0)
    await controller.enqueueSong(first)
    await controller.enqueueSong(second)
    let resolvePlay: () => void = () => {}
    transport.queuePlay(new Promise<void>((resolve) => (resolvePlay = resolve)))
    const cleanup = bindPlaybackEvents(store, transport, controller)

    transport.emit('ended')
    transport.emit('ended')
    await flushPromises()
    expect(transport.playCalls).toBe(2)
    resolvePlay()
    await flushPromises()

    expect(store.playback.queue).toEqual([queueItem('entry-2', second)])
    cleanup()
  })

  it('throttles position observations and removes exact listeners during cleanup', async () => {
    const current = song('current')
    const { bridge, controller, store, transport } = setup(playbackStore([current]))
    await controller.initialize()
    await controller.playSong(current, 0)
    transport.duration = 60
    const cleanup = bindPlaybackEvents(store, transport, controller)

    transport.currentTime = 1
    transport.emit('timeupdate')
    transport.currentTime = 2
    transport.emit('timeupdate')
    await flushPromises()
    expect(bridge.observations).toHaveLength(1)
    expect(store.playback).toMatchObject({ currentTime: 2, duration: 60 })
    expect(transport.listenerCount('ended')).toBe(1)
    expect(transport.listenerCount('error')).toBe(1)

    cleanup()
    expect(transport.listenerCount('ended')).toBe(0)
    expect(transport.listenerCount('error')).toBe(0)
  })
})

describe('Jellyfin playback interruptions', () => {
  const remote = song('jf_abcdabcdabcdabcd_a1_aa', {
    jellyfinAudio: { durationMs: 60_000, transcodes: true },
  })
  const next = song('next')

  it('bounds a hanging first play, retains the failed title, then retries that track after reconnecting', async () => {
    vi.useFakeTimers()
    const health = vi.spyOn(jellyfinHealth, 'check').mockResolvedValue('unreachable')
    try {
      const { controller, store, transport } = setup()
      await controller.initialize()
      transport.queuePlay(new Promise(() => {}))
      const failure = expect(controller.playTracks([remote, next], 0)).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(750)
      await failure
      expect(store.playback.issue).toMatchObject({ reason: 'unreachable', title: remote.title })
      expect(store.playback.isPaused).toBe(true)
      health.mockResolvedValue('reachable')
      await controller.retryPlayback()
      expect(store.playback.current?.id).toBe(remote.id)
      expect(store.playback.isPaused).toBe(false)
      expect(store.playback.issue).toBeUndefined()
      expect(health).toHaveBeenCalledTimes(2)
    } finally {
      health.mockRestore()
      vi.useRealTimers()
    }
  })

  it('times out a restored Jellyfin selection even when metadata is still pending', async () => {
    vi.useFakeTimers()
    const health = vi.spyOn(jellyfinHealth, 'check').mockResolvedValue('unreachable')
    try {
      const checkpoint = 8240
      const bridge = new FakePlaybackBridge({
        ...emptySnapshot(),
        context: { cursor: 0, order: [0], trackIds: [remote.id] },
        current: { trackId: remote.id, queueEntryId: null, resumeContextIndex: null, contextIndex: 0 },
        positionMs: checkpoint,
      })
      const store = playbackStore()
      const controller = createPlaybackController(store, new FakeAudioTransport(), async () => remote.path, bridge, {
        metadata: new PlaybackMetadata(
          async () => [],
          async () => new Promise(() => {})
        ),
      })
      await controller.initialize()
      const failed = expect(controller.resumeSong()).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(800)
      await failed
      expect(store.playback.issue).toMatchObject({ trackId: remote.id, reason: 'unreachable' })
      expect(store.playback.currentTime).toBe(checkpoint / 1000)
      expect(store.playback.isPaused).toBe(true)
    } finally {
      health.mockRestore()
      vi.useRealTimers()
    }
  })

  it('identifies a failed Jellyfin choice beside a previously playing local song and retries only the choice', async () => {
    const { controller, store, transport } = setup()
    await controller.initialize()
    await controller.playSong(next, 0)
    transport.queuePlay(Promise.reject(new PlaybackFailure('missing')))
    await expect(controller.playTracks([remote, next], 0)).rejects.toThrow()
    expect(store.playback.current?.id).toBe(next.id)
    expect(store.playback.issue).toEqual({ reason: 'missing', trackId: remote.id, title: remote.title })
    await controller.retryPlayback()
    expect(store.playback.current?.id).toBe(remote.id)
    expect(store.playback.issue).toBeUndefined()
  })

  it('ignores an outage reported for an abandoned play attempt', async () => {
    vi.useFakeTimers()
    const check = deferred()
    const health = vi.spyOn(jellyfinHealth, 'check').mockReturnValue(check.promise.then(() => 'unreachable'))
    try {
      const { controller, store, transport } = setup()
      await controller.initialize()
      transport.queuePlay(new Promise(() => {}))
      const first = controller.playSong(remote, 0)
      await vi.advanceTimersByTimeAsync(800)
      await controller.playSong(next, 0)
      check.resolve()
      await first
      expect(store.playback.current?.id).toBe(next.id)
      expect(store.playback.isPaused).toBe(false)
      expect(store.playback.issue).toBeUndefined()
    } finally {
      health.mockRestore()
      vi.useRealTimers()
    }
  })

  it('detects a silent remote stall once, preserves its checkpoint, and ignores buffering that resumes', async () => {
    vi.useFakeTimers()
    const health = vi.spyOn(jellyfinHealth, 'check').mockResolvedValue('unreachable')
    try {
      const { controller, store, bridge, transport } = setup()
      await controller.initialize()
      await controller.playTracks([remote, next], 0)
      const stop = bindPlaybackEvents(store, transport, controller)
      transport.currentTime = 12
      transport.emit('timeupdate')
      transport.emit('waiting')
      await vi.advanceTimersByTimeAsync(1000)
      transport.currentTime = 13
      transport.emit('timeupdate')
      await vi.advanceTimersByTimeAsync(3000)
      expect(transport.loadedSources).toHaveLength(1)
      transport.queuePlay(new Promise(() => {}))
      transport.emit('waiting')
      transport.emit('stalled')
      await vi.advanceTimersByTimeAsync(4000)
      expect(store.playback.issue?.reason).toBe('unreachable')
      expect(store.playback.isPaused).toBe(true)
      expect((await bridge.getSnapshot()).positionMs).toBe(13_000)
      expect(bridge.commands.filter(({ type }) => type === 'ended')).toHaveLength(0)
      expect(transport.loadedSources).toHaveLength(2)
      stop()
    } finally {
      health.mockRestore()
      vi.useRealTimers()
    }
  })

  it.each(['ended', 'error', 'rewind'] as const)(
    'recovers from %s at the current position without consuming the queue',
    async (event) => {
      for (const checkpoint of [2, 17.5, 57]) {
        const { controller, store, bridge, transport } = setup(playbackStore([remote]))
        await controller.initialize()
        await controller.playSong(remote, 0)
        await controller.setRepeatMode('one')
        await controller.enqueueSong(next)
        const cleanup = bindPlaybackEvents(store, transport, controller)
        transport.currentTime = checkpoint
        transport.emit('timeupdate')
        await flushPromises()

        if (event === 'rewind') {
          transport.currentTime = 0
          transport.emit('durationchange')
          transport.emit('timeupdate')
        } else if (event === 'ended') {
          // A shortened decoder duration must not turn a partial stream into a completed track.
          transport.duration = checkpoint
          transport.emit('ended')
          transport.emit('ended')
        } else {
          transport.emit('error')
        }
        await vi.waitFor(() => {
          expect(transport.loadedSources).toHaveLength(2)
          expect(store.playback.isPaused).toBe(false)
        })
        await flushPromises()
        const original = new URL(transport.loadedSources[0].source)
        const resumed = new URL(transport.loadedSources[1].source)
        expect(resumed.searchParams.get('startMs')).toBe(String(Math.round(Math.min(checkpoint, 55) * 1000)))
        expect(original.searchParams.get('streamId')).toBeTruthy()
        expect(resumed.searchParams.get('streamId')).not.toBe(original.searchParams.get('streamId'))
        expect(store.playback.current?.id).toBe(remote.id)
        expect(store.playback.queue).toEqual([queueItem('entry-1', next)])
        expect((await bridge.getSnapshot()).positionMs).toBe(Math.round(checkpoint * 1000))
        expect((await bridge.getSnapshot()).durationMs).toBe(60_000)
        cleanup()
      }
    }
  )

  it.each([true, false])(
    'starts each new Jellyfin selection at zero even if load retained the old clock (transcoding %s)',
    async (transcodes) => {
      const tracks = ['aa', 'bb'].map((suffix) =>
        song('jf_abcdabcdabcdabcd_a1_' + suffix, { jellyfinAudio: { durationMs: 60_000, transcodes } })
      )
      const { controller, store, transport } = setup(playbackStore(tracks))
      const unbind = bindPlaybackEvents(store, transport, controller)
      for (const index of [0, 1, 1, 0]) {
        await controller.playTracks(tracks, index)
        transport.emit('timeupdate')
        expect([transport.currentTime, store.playback.currentTime]).toEqual([0, 0])
        transport.currentTime = 37
        transport.emit('timeupdate')
        expect(store.playback.currentTime).toBe(37)
      }
      unbind()
    }
  )
  it('pauses after the retry is exhausted and resumes manually from the new checkpoint', async () => {
    const { controller, store, bridge, transport } = setup(playbackStore([remote]))
    await controller.initialize()
    await controller.playSong(remote, 0)
    transport.currentTime = 10
    await controller.handleEnded()
    expect(transport.loadedSources).toHaveLength(2)
    transport.currentTime = 16
    await controller.handleEnded()
    expect(transport.loadedSources).toHaveLength(2)
    expect(store.playback.isPaused).toBe(true)
    expect(store.playback.issue?.reason).toBe('interrupted')
    expect((await bridge.getSnapshot()).positionMs).toBe(16_000)
    await controller.resumeSong()
    expect(new URL(transport.loadedSources.at(-1)!.source).searchParams.get('startMs')).toBe('16000')
    expect(store.playback.currentTime).toBe(16)
    expect(store.playback.isPaused).toBe(false)
  })

  it.each([true, false])('bounds an overlong Jellyfin clock and advances once (transcoded %s)', async (transcodes) => {
    const track = { ...remote, jellyfinAudio: { durationMs: 229_459, transcodes } }
    const { controller, store, bridge, transport } = setup(playbackStore([track, next]))
    await controller.initialize()
    await controller.playTracks([track, next], 0)
    const cleanup = bindPlaybackEvents(store, transport, controller)
    transport.currentTime = 229.6
    transport.emit('timeupdate')
    expect(store.playback.currentTime).toBe(229.459)
    transport.currentTime = 664
    transport.emit('timeupdate')
    transport.emit('durationchange')
    transport.emit('ended')
    await flushPromises()
    expect(bridge.commands.filter((command) => command.type === 'ended')).toHaveLength(1)
    expect(store.playback.current?.id).toBe(next.id)
    expect(store.playback.currentTime).toBe(0)
    cleanup()
  })

  it('still repeats from the beginning after the expected end', async () => {
    const { controller, store, transport } = setup(playbackStore([remote]))
    await controller.initialize()
    await controller.playSong(remote, 0)
    await controller.setRepeatMode('one')
    transport.currentTime = 59.8
    await controller.handleEnded()
    expect(store.playback.current?.id).toBe(remote.id)
    expect(store.playback.currentTime).toBe(0)
    expect(transport.loadedSources).toHaveLength(2)
    const [initial, repeat] = transport.loadedSources.map(({ source }) => new URL(source).searchParams)
    expect(repeat.has('startMs')).toBe(false)
    expect(repeat.get('streamId')).not.toBe(initial.get('streamId'))
  })

  it('lets Next supersede an in-flight automatic resume', async () => {
    const { controller, store, transport } = setup(playbackStore([remote, next]))
    await controller.initialize()
    await controller.playTracks([remote, next], 0)
    transport.currentTime = 15
    const resumed = deferred()
    transport.queuePlay(resumed.promise)
    const automatic = controller.handleEnded()
    await flushPromises()
    await controller.nextSong()
    resumed.resolve()
    await automatic
    expect(store.playback.current?.id).toBe(next.id)
    expect(store.playback.currentTime).toBe(0)
    expect(transport.loadedSongId).toBe(next.id)
  })
})
