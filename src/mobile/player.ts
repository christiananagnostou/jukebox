import { AUDIO_CACHE, saveOfflineTrack } from '../../src-tauri/src/remote_access/data-cache.js'
import {
  MAX_QUEUE_LENGTH,
  appendQueue,
  clampSeekTarget,
  clearPersistedSession,
  clearQueue,
  createPersistedSession,
  currentTrack,
  endTrack,
  jellyfinTrackReference,
  loadPersistedSession,
  mediaSessionPositionState,
  nextTrack,
  previousTrack,
  removeQueueOccurrence,
  replaceQueue,
  restoreQueue,
  savePersistedSession,
  selectTrack,
} from '../../src-tauri/src/remote_access/player-core.js'
import type { JellyfinItem } from '../jellyfin/model'
import type { MobileQueueContinuation } from './library'
import { mobileJellyfinTrack, streamUrl, trackArtwork } from './model'
import type { PlayerModel, PlayerTrack, Recovery } from './model'

export const SESSION_KEY = 'jukebox.private-player.session'
/** One stable HTMLAudioElement for the whole PWA lifetime. UI navigation never owns transport. */
export class PlayerController {
  private cleanups: (() => void)[] = []
  private epoch = 0
  private playAttempt = 0
  private endedHandled = false
  private failed = false
  private remoteCheck?: AbortController
  private checkpointBucket = -1
  private positionBucket = -1
  private resumePosition = 0
  private destroyed = false
  private downloadPending = false
  private continuation?: MobileQueueContinuation
  private nextPage?: { controller: AbortController; work: Promise<boolean> }
  constructor(
    readonly state: PlayerModel,
    readonly audio: HTMLAudioElement,
    private storage: Storage | null,
    private fetcher: typeof fetch = (...args) => fetch(...args)
  ) {
    this.listen(audio, 'playing', () => {
      this.failed = false
      this.endedHandled = false
      this.feedback()
      this.sync()
      this.mediaState()
    })
    this.listen(audio, 'pause', () => {
      if (audio.paused) ++this.playAttempt
      this.sync()
      this.checkpoint()
      this.mediaState()
      if (!this.failed && !audio.ended) this.feedback()
    })
    this.listen(audio, 'waiting', () => {
      if (state.active && !audio.paused) this.feedback('Buffering…')
    })
    this.listen(audio, 'stalled', () => {
      if (state.active && !audio.paused) this.feedback('Reconnecting…', '', ['retry'])
    })
    this.listen(audio, 'error', () => {
      if (!state.active || !audio.getAttribute('src')) return
      this.failed = true
      void this.classifyFailure(state.active, this.epoch)
    })
    this.listen(audio, 'ended', () => {
      if (this.endedHandled || !audio.ended) return
      this.endedHandled = true
      const next = endTrack(state.queue)
      if (next !== state.queue && next.currentIndex !== null) void this.playAt(next.currentIndex)
      else
        void this.next().then((advanced) => {
          if (!advanced && audio.ended && this.state.feedback.heading === 'Now playing') this.feedback('End of queue')
        })
    })
    this.listen(audio, 'loadedmetadata', () => {
      if (this.resumePosition) {
        this.seek(this.resumePosition)
        this.resumePosition = 0
      }
      this.sync()
      this.mediaPosition()
    })
    this.listen(audio, 'durationchange', () => {
      this.sync()
      this.mediaPosition()
    })
    this.listen(audio, 'timeupdate', () => {
      this.sync()
      const bucket = Math.floor(audio.currentTime / 5)
      if (bucket !== this.checkpointBucket) {
        this.checkpointBucket = bucket
        this.checkpoint()
      }
      const second = Math.floor(audio.currentTime)
      if (second !== this.positionBucket) {
        this.positionBucket = second
        this.mediaPosition()
      }
    })
    this.listen(window, 'pagehide', () => this.checkpoint())
    this.listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.checkpoint()
      else this.refreshRemoteAccess()
    })
    this.installMediaSession()
    this.restore()
    state.ready = true
    this.sync()
  }
  private listen(target: EventTarget, name: string, handler: EventListener) {
    target.addEventListener(name, handler)
    this.cleanups.push(() => target.removeEventListener(name, handler))
  }
  feedback(heading = 'Now playing', message = '', actions: Recovery[] = []) {
    if (!this.destroyed) this.state.feedback = { heading, message, actions }
  }
  private sync() {
    const s = this.state
    s.paused = this.audio.paused
    s.position = s.active && Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0
    s.duration = s.active && Number.isFinite(this.audio.duration) ? this.audio.duration : 0
  }
  private source(track: PlayerTrack, position = 0, intent: 'restore' | 'play' = 'play') {
    ++this.epoch
    this.cancelRemoteCheck()
    this.failed = false
    this.endedHandled = false
    this.checkpointBucket = -1
    this.positionBucket = -1
    this.resumePosition = position
    this.state.active = track
    this.state.position = position
    this.state.duration = 0
    if (intent !== 'restore' || track.remoteState !== 'unverified') this.audio.src = streamUrl(track)
    this.feedback()
    this.mediaTrack(track)
    if (track.remoteState === 'unverified') this.checkRemoteTrack(track)
    void this.updateOffline()
  }
  private mediaTrack(track: PlayerTrack | null) {
    if ('mediaSession' in navigator && 'MediaMetadata' in window) {
      try {
        const artwork = trackArtwork(track)
        navigator.mediaSession.metadata =
          track && track.remoteState !== 'unverified'
            ? new MediaMetadata({
                title: track.title || track.file,
                artist: track.artist,
                album: track.album,
                artwork: artwork ? [{ src: new URL(artwork, window.location.origin).href }] : [],
              })
            : null
      } catch {
        /* Optional media capability. */
      }
    }
  }
  private cancelRemoteCheck() {
    this.remoteCheck?.abort()
    this.remoteCheck = undefined
  }
  private checkRemoteTrack(track: PlayerTrack) {
    if (this.remoteCheck || this.destroyed) return
    if (!navigator.onLine) {
      this.feedback('Offline', 'Connect to Jellyfin to play this track.', ['retry'])
      return
    }
    const epoch = this.epoch
    const controller = new AbortController()
    this.remoteCheck = controller
    const timeout = setTimeout(() => controller.abort(), 5000)
    const current = () => this.remoteCheck === controller && !this.destroyed && this.epoch === epoch
    if (track.remoteState === 'unverified') this.feedback('Checking Jellyfin access…')
    const fetcher = this.fetcher
    void (async () => {
      try {
        const response = await fetcher(`/api/jellyfin/${encodeURIComponent(track.id)}/metadata`, {
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!current()) return
        if ([401, 403, 404].includes(response.status)) {
          this.jellyfinAccessLost()
          return
        }
        if (!response.ok) throw new Error('Jellyfin metadata is unavailable.')
        const item = (await response.json()) as JellyfinItem
        if (!current()) return
        if (item.id !== track.id) throw new Error('Jellyfin returned a different track.')
        const authorized = mobileJellyfinTrack(item)
        this.state.queue = {
          ...this.state.queue,
          queue: this.state.queue.queue.map((entry) => (entry.id === authorized.id ? authorized : entry)),
        }
        this.state.active = authorized
        if (!this.audio.getAttribute('src')) this.audio.src = streamUrl(authorized)
        this.mediaTrack(authorized)
        if (!this.failed) this.feedback()
      } catch {
        if (current()) this.feedback('Jellyfin unavailable', 'Retry when connected.', ['retry'])
      } finally {
        clearTimeout(timeout)
        if (this.remoteCheck === controller) this.remoteCheck = undefined
      }
    })()
  }
  /** Authorization is independent of which source the library is browsing. */
  refreshRemoteAccess() {
    if (!this.state.active?.remoteState || this.remoteCheck) return
    const track = this.state.active
    this.redactRemoteMetadata()
    this.checkRemoteTrack(jellyfinTrackReference(track.id))
  }
  private redactRemoteMetadata() {
    if (!this.state.queue.queue.some((track) => track.remoteState === 'authorized')) return
    const queue = this.state.queue.queue.map((track) => (track.remoteState ? jellyfinTrackReference(track.id) : track))
    this.state.queue = { ...this.state.queue, queue }
    if (this.state.active?.remoteState) {
      this.state.active = currentTrack(this.state.queue)
      this.mediaTrack(this.state.active)
    }
  }
  private revokeRemoteAccess() {
    this.redactRemoteMetadata()
    if (!this.state.active?.remoteState) return
    this.resumePosition ||= this.audio.currentTime || this.state.position
    this.cancelRemoteCheck()
    ++this.epoch
    ++this.playAttempt
    this.failed = true
    this.audio.pause()
    this.audio.removeAttribute('src')
    this.audio.load()
    this.sync()
    this.checkpoint()
  }
  jellyfinAccessLost() {
    this.resetContinuation()
    const remoteActive = Boolean(this.state.active?.remoteState)
    this.revokeRemoteAccess()
    if (remoteActive)
      this.feedback('Jellyfin track unavailable', 'Check Jellyfin access in desktop Library settings.', [
        'retry',
        'skip',
        'remove',
      ])
  }
  offline() {
    this.resetContinuation()
    this.revokeRemoteAccess()
    this.feedback('Offline', 'Saved songs are available on this device.', this.state.active ? ['retry'] : [])
  }
  /** Call synchronously from the native gesture bridge; never await network before audio.play(). */
  async play(): Promise<boolean> {
    const track = this.state.active
    if (!track || this.destroyed) return false
    if (track.remoteState === 'unverified') this.checkRemoteTrack(track)
    if (!this.audio.getAttribute('src')) this.audio.src = streamUrl(track)
    const epoch = this.epoch
    const attempt = ++this.playAttempt
    try {
      await this.audio.play()
      return epoch === this.epoch && attempt === this.playAttempt && !this.destroyed
    } catch {
      if (epoch === this.epoch && attempt === this.playAttempt && !this.destroyed) {
        this.failed = true
        this.feedback('Ready to play', 'Tap the play control to start audio.')
      }
      return false
    } finally {
      if (epoch === this.epoch && !this.destroyed) this.sync()
    }
  }
  toggle() {
    if (this.audio.paused) void this.play()
    else this.pause()
  }
  pause() {
    ++this.playAttempt
    this.audio.pause()
  }
  select(tracks: PlayerTrack[], index: number, continuation?: MobileQueueContinuation) {
    if (!Number.isInteger(index) || index < 0 || index >= tracks.length) return Promise.resolve(false)
    const start = Math.floor(index / MAX_QUEUE_LENGTH) * MAX_QUEUE_LENGTH
    this.resetContinuation()
    this.setContinuation(continuation)
    this.state.queue = replaceQueue(this.state.queue, tracks.slice(start, start + MAX_QUEUE_LENGTH))
    return this.playAt(index - start)
  }
  playAt(index: number): Promise<boolean> {
    const selected = selectTrack(this.state.queue, index)
    if (selected.currentIndex !== index) return Promise.resolve(false)
    this.state.queue = selected
    const track = currentTrack(selected)
    if (!track) return Promise.resolve(false)
    this.source(track)
    this.checkpoint()
    if (selected.queue.length - index <= 3) void this.prefetchNext()
    return this.play()
  }
  async next() {
    const next = nextTrack(this.state.queue)
    if (next !== this.state.queue && next.currentIndex !== null) return this.playAt(next.currentIndex)
    const epoch = this.epoch
    const attempt = this.playAttempt
    if (!this.continuation || !(await this.prefetchNext()) || epoch !== this.epoch || attempt !== this.playAttempt)
      return false
    const index = this.state.queue.currentIndex
    if (index === null || index + 1 >= this.state.queue.queue.length) return false
    return this.playAt(index + 1)
  }

  private resetContinuation() {
    this.nextPage?.controller.abort()
    this.nextPage = undefined
    this.setContinuation(undefined)
  }

  private setContinuation(continuation?: MobileQueueContinuation) {
    this.continuation = continuation
    this.state.canLoadMore = Boolean(continuation)
  }

  private prefetchNext(): Promise<boolean> {
    if (this.nextPage) return this.nextPage.work
    const continuation = this.continuation
    if (!continuation) return Promise.resolve(false)
    const controller = new AbortController()
    const work = Promise.resolve().then(async () => {
      try {
        const { tracks, next } = await continuation.read(controller.signal)
        if (controller.signal.aborted || this.continuation !== continuation || !tracks.length) return false
        const queue = this.state.queue
        const overflow = Math.max(0, queue.queue.length + tracks.length - MAX_QUEUE_LENGTH)
        const current = queue.currentIndex
        if (current === null || overflow > current) return false
        this.state.queue = appendQueue(
          overflow
            ? {
                queue: queue.queue.slice(overflow),
                currentIndex: current - overflow,
              }
            : queue,
          tracks
        )
        this.setContinuation(next)
        this.checkpoint()
        return true
      } catch {
        if (!controller.signal.aborted && this.audio.ended)
          this.feedback('Queue could not continue', 'Select a song from the library to continue.')
        return false
      } finally {
        if (this.nextPage?.controller === controller) this.nextPage = undefined
      }
    })
    this.nextPage = { controller, work }
    return work
  }
  previous() {
    if (this.audio.currentTime > 3 || this.state.queue.currentIndex === 0) {
      this.seek(0)
      return this.play()
    }
    const previous = previousTrack(this.state.queue)
    if (previous !== this.state.queue && previous.currentIndex !== null) return this.playAt(previous.currentIndex)
    return Promise.resolve(false)
  }
  seek(position: number) {
    const target = clampSeekTarget(position, this.audio.duration)
    if (target === null) return
    try {
      this.audio.currentTime = target
      this.sync()
      this.mediaPosition()
      this.checkpoint()
    } catch {
      /* Metadata not ready yet. */
    }
  }
  retry() {
    if (this.state.active) {
      if (this.audio.getAttribute('src')) this.audio.load()
      return this.play()
    }
    return Promise.resolve(false)
  }
  recover(action: Recovery) {
    if (action === 'retry') return this.retry()
    if (action === 'skip') return this.next()
    if (this.state.queue.currentIndex !== null) this.remove(this.state.queue.currentIndex)
  }
  remove(index: number) {
    const removing = index === this.state.queue.currentIndex
    this.state.queue = removeQueueOccurrence(this.state.queue, index)
    if (removing) {
      this.stop()
      this.feedback('Choose a song')
    }
    this.checkpoint()
  }
  clear() {
    this.resetContinuation()
    this.state.queue = clearQueue(this.state.queue)
    this.stop()
    this.feedback('Queue empty')
    if (this.storage) clearPersistedSession(this.storage, SESSION_KEY)
  }
  private stop() {
    ++this.epoch
    this.cancelRemoteCheck()
    this.resumePosition = 0
    this.failed = false
    this.audio.pause()
    this.audio.removeAttribute('src')
    this.audio.load()
    this.state.active = null
    this.sync()
    this.mediaTrack(null)
  }
  checkpoint() {
    const s = this.state
    if (!this.storage) return
    if (!s.queue.queue.length) {
      clearPersistedSession(this.storage, SESSION_KEY)
      return
    }
    const position =
      s.queue.currentIndex === null
        ? 0
        : Math.max(0, Math.round((this.resumePosition || this.audio.currentTime || 0) * 1000))
    const session = createPersistedSession(s.queue, position, Date.now())
    if (session) savePersistedSession(this.storage, SESSION_KEY, session)
  }
  private restore() {
    if (!this.storage) return
    const session = loadPersistedSession(this.storage, SESSION_KEY)
    if (!session) return
    this.state.queue = restoreQueue(session)
    const track = currentTrack(this.state.queue)
    if (track) this.source(track, session.positionMilliseconds / 1000, 'restore')
  }
  private async probe(track: PlayerTrack) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const fetcher = this.fetcher
      const response = await fetcher(streamUrl(track), {
        headers: { Range: 'bytes=0-0' },
        cache: 'no-store',
        signal: controller.signal,
      })
      void response.body?.cancel().catch(() => {})
      if (track.remoteState && [401, 403, 404].includes(response.status)) return 'revoked'
      return response.status === 404 ? 'unavailable' : response.ok ? 'available' : 'network'
    } catch {
      return 'network'
    } finally {
      clearTimeout(timer)
    }
  }
  private async classifyFailure(track: PlayerTrack, epoch: number) {
    const availability = await this.probe(track)
    if (this.destroyed || epoch !== this.epoch || !this.failed) return
    if (availability === 'revoked') {
      this.jellyfinAccessLost()
      return
    }
    this.feedback(
      availability === 'unavailable' ? 'Track unavailable' : navigator.onLine ? 'Playback interrupted' : 'Offline',
      '',
      availability === 'unavailable' ? ['skip', 'remove'] : ['retry']
    )
  }
  async updateOffline() {
    const track = this.state.active
    if (track?.remoteState) {
      this.state.offline = 'unavailable'
      return
    }
    if (!track || this.downloadPending) return
    const epoch = this.epoch
    try {
      const saved = await (await caches.open(AUDIO_CACHE)).match(streamUrl(track))
      if (epoch === this.epoch && !this.destroyed) this.state.offline = saved ? 'saved' : 'available'
    } catch {
      if (epoch === this.epoch && !this.destroyed) this.state.offline = 'unavailable'
    }
  }
  async toggleOffline() {
    const track = this.state.active
    if (track?.remoteState) return
    if (!track || this.downloadPending) return
    this.downloadPending = true
    this.state.offline = 'saving'
    const epoch = this.epoch
    try {
      const cache = await caches.open(AUDIO_CACHE)
      const url = streamUrl(track)
      if (await cache.match(url)) {
        await cache.delete(url)
        if (epoch === this.epoch) this.feedback('Offline copy removed')
      } else {
        await saveOfflineTrack(cache, url, this.fetcher)
        if (epoch === this.epoch)
          this.feedback('Saved offline', 'Your five most recently saved songs stay available offline.')
      }
    } catch (error) {
      if (epoch === this.epoch)
        this.feedback(
          'Could not save offline',
          error instanceof Error ? error.message : 'Free some storage and try again.'
        )
    } finally {
      this.downloadPending = false
      await this.updateOffline()
    }
  }
  private mediaState() {
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = this.audio.paused ? 'paused' : 'playing'
      } catch {
        /* Optional capability. */
      }
    }
  }
  private mediaPosition() {
    const position = mediaSessionPositionState(this.audio.duration, this.audio.currentTime, this.audio.playbackRate)
    if (position && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.setPositionState?.(position)
      } catch {
        /* Optional capability. */
      }
    }
  }
  private installMediaSession() {
    if (!('mediaSession' in navigator)) return
    const handlers: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = {
      play: () => {
        void this.play()
      },
      pause: () => this.pause(),
      nexttrack: () => {
        void this.next()
      },
      previoustrack: () => {
        void this.previous()
      },
      seekto: ({ seekTime }) => {
        if (seekTime !== undefined) this.seek(seekTime)
      },
      seekbackward: ({ seekOffset = 10 }) => this.seek(this.audio.currentTime - seekOffset),
      seekforward: ({ seekOffset = 10 }) => this.seek(this.audio.currentTime + seekOffset),
    }
    for (const [name, handler] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(name as MediaSessionAction, handler)
        this.cleanups.push(() => {
          try {
            navigator.mediaSession.setActionHandler(name as MediaSessionAction, null)
          } catch {
            /* Optional capability. */
          }
        })
      } catch {
        /* Unsupported action on older WebKit. */
      }
    }
  }
  dispose() {
    this.checkpoint()
    this.destroyed = true
    this.resetContinuation()
    ++this.epoch
    this.cancelRemoteCheck()
    this.cleanups.forEach((cleanup) => cleanup())
    this.cleanups = []
    this.audio.pause()
    this.state.ready = false
  }
}
