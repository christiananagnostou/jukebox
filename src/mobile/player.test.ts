// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

import {
  createPersistedSession,
  createPlayerState,
  jellyfinTrackReference,
  replaceQueue,
  selectTrack,
} from '../../src-tauri/src/remote_access/player-core.js'
import { initialPlayer, mobileJellyfinTrack } from './model'
import type { PlayerTrack } from './model'
import { PlayerController, SESSION_KEY } from './player'

const tracks: PlayerTrack[] = ['one', 'two', 'three'].map((id) => ({
  id,
  title: id,
  file: `${id}.mp3`,
  artist: id,
  album: 'Together',
  duration: '3:00',
  codec: 'mp3',
}))
const remote = {
  id: 'jf_abc0abcd0123456789abcdef01234567_a0_ab',
  kind: 'tracks' as const,
  name: 'Authorized Jellyfin song',
  album: 'Private Album',
  artist: 'Private Artist',
  duration: '3:00',
  trackNumber: 1,
}
function save(rows: PlayerTrack[], index: number) {
  const queue = selectTrack(replaceQueue(createPlayerState(), rows), index)
  localStorage.setItem(SESSION_KEY, JSON.stringify(createPersistedSession(queue, 42000, Date.now())))
}
let audio: HTMLAudioElement, paused: boolean, controller: PlayerController
let state: ReturnType<typeof initialPlayer>
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
beforeEach(() => {
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
    clear: () => saved.clear(),
  })
  paused = true
  audio = document.createElement('audio')
  state = initialPlayer()
  Object.defineProperties(audio, { paused: { get: () => paused }, duration: { get: () => 180 } })
  audio.play = vi.fn(async () => {
    paused = false
    audio.dispatchEvent(new Event('playing'))
  })
  audio.pause = vi.fn(() => {
    paused = true
    audio.dispatchEvent(new Event('pause'))
  })
  audio.load = vi.fn()
})
afterEach(() => {
  controller?.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
const start = (fetcher: typeof fetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('x'))) =>
  (controller = new PlayerController(state, audio, localStorage, fetcher))
describe('persistent mobile audio controller', () => {
  it('extends playback at a catalog boundary and retains the exact chosen copy in the checkpoint', async () => {
    start()
    const pin = mobileJellyfinTrack(remote)
    const read = vi.fn(async () => ({ tracks: tracks.slice(1) }))
    await controller.select([pin], 0, { read })
    await controller.next()
    expect(read).toHaveBeenCalledOnce()
    expect(state.active?.id).toBe('two')
    const saved = JSON.parse(localStorage.getItem(SESSION_KEY)!)
    expect(saved.queue[0]).toEqual({ source: 'jellyfin', id: pin.id })
    expect(saved.currentIndex).toBe(1)
  })

  it('discards a continuation when a newer tap replaces playback', async () => {
    start()
    let complete!: (page: { tracks: PlayerTrack[] }) => void
    const pending = new Promise<{ tracks: PlayerTrack[] }>((resolve) => {
      complete = resolve
    })
    const read = vi.fn(() => pending)
    await controller.select([tracks[0]], 0, { read })
    const previous = controller.next()
    await controller.select([tracks[2]], 0)
    complete({ tracks: [tracks[1]] })
    expect(await previous).toBe(false)
    expect(state.active?.id).toBe('three')
    expect(state.queue.queue.map(({ id }) => id)).toEqual(['three'])
  })

  it('starts audio synchronously and updates the full reactive snapshot', async () => {
    start()
    const playing = controller.select(tracks, 0)
    expect(audio.play).toHaveBeenCalledTimes(1)
    await playing
    expect(state.active?.artist).toBe('one')
    expect(state.paused).toBe(false)
    await controller.next()
    expect(state.active?.artist).toBe('two')
    audio.currentTime = 20
    await controller.previous()
    expect(audio.currentTime).toBe(0)
    expect(state.active?.id).toBe('two')
    await controller.previous()
    expect(state.active?.id).toBe('one')
  })
  it('keeps routine pause quiet and clears exceptional feedback after playback resumes', async () => {
    start()
    await controller.select(tracks, 0)
    audio.dispatchEvent(new Event('waiting'))
    expect(state.feedback.heading).toBe('Buffering…')
    audio.dispatchEvent(new Event('stalled'))
    expect(state.feedback.actions).toEqual(['retry'])
    controller.toggle()
    expect(state.feedback.heading).toBe('Now playing')
    expect(state.feedback.actions).toEqual([])
    controller.toggle()
    await settle()
    expect(state.paused).toBe(false)
  })
  it('ignores rejected play requests from a superseded track', async () => {
    start()
    let reject!: (error: Error) => void
    vi.mocked(audio.play).mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail
        })
    )
    const first = controller.select(tracks, 0)
    await controller.next()
    reject(new Error('Old playback rejected'))
    await first
    expect(state.active?.id).toBe('two')
    expect(state.feedback.heading).toBe('Now playing')
  })
  it('does not turn an intentional pause into an error when WebKit rejects pending play', async () => {
    start()
    let reject!: (error: Error) => void
    vi.mocked(audio.play).mockImplementationOnce(() => {
      paused = false
      return new Promise((_, fail) => {
        reject = fail
      })
    })
    const pending = controller.select(tracks, 0)
    controller.toggle()
    reject(new DOMException('Playback was aborted by pause', 'AbortError'))
    expect(await pending).toBe(false)
    expect(state.paused).toBe(true)
    expect(state.feedback).toEqual({ heading: 'Now playing', message: '', actions: [] })
  })
  it('ignores an old failure probe after the same track successfully resumes', async () => {
    let resolve!: (response: Response) => void
    start(
      vi.fn<typeof fetch>().mockImplementation(
        () =>
          new Promise((done) => {
            resolve = done
          })
      )
    )
    await controller.select(tracks, 0)
    audio.dispatchEvent(new Event('error'))
    await controller.play()
    resolve(new Response('', { status: 404 }))
    await settle()
    expect(state.paused).toBe(false)
    expect(state.feedback.actions).toEqual([])
  })
  it('ignores a late unavailable probe after the track changes', async () => {
    let resolve!: (response: Response) => void
    start(
      vi.fn<typeof fetch>().mockImplementation(
        () =>
          new Promise((done) => {
            resolve = done
          })
      )
    )
    await controller.select(tracks, 0)
    audio.dispatchEvent(new Event('error'))
    await controller.next()
    resolve(new Response('', { status: 404 }))
    await settle()
    expect(state.active?.id).toBe('two')
    expect(state.feedback.actions).toEqual([])
  })
  it('migrates a local checkpoint and restores without autoplay', async () => {
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        version: 1,
        catalogRevision: '1',
        queue: tracks,
        currentIndex: 1,
        positionMilliseconds: 45000,
        savedAtMilliseconds: Date.now(),
        paused: true,
      })
    )
    start()
    expect(state.active?.id).toBe('two')
    expect(audio.play).not.toHaveBeenCalled()
    audio.dispatchEvent(new Event('loadedmetadata'))
    expect(audio.currentTime).toBe(45)
    expect(state.queue.queue).toHaveLength(3)
    expect(JSON.parse(localStorage.getItem(SESSION_KEY)!)).toMatchObject({ version: 2, currentIndex: 1 })
  })

  it('keeps duplicate remote occurrences and resumes only after verifying the current track', async () => {
    const reference = jellyfinTrackReference(remote.id)
    save([tracks[0], reference, reference, tracks[1]], 2)
    let reply!: (value: Response) => void
    const fetcher = vi.fn<typeof fetch>(
      () =>
        new Promise((resolve) => {
          reply = resolve
        })
    )
    start(fetcher)
    expect(state.active).toEqual(reference)
    expect(audio.getAttribute('src')).toBeNull()
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(`/api/jellyfin/${remote.id}/metadata`, {
      cache: 'no-store',
      signal: expect.any(AbortSignal),
    })
    reply(Response.json(remote))
    await settle()
    expect(state.active?.title).toBe(remote.name)
    expect(state.queue.queue.map(({ id }) => id)).toEqual(['one', remote.id, remote.id, 'two'])
    expect(state.queue.currentIndex).toBe(2)
    expect(audio.getAttribute('src')).toBe(`/api/jellyfin/${remote.id}/stream`)
    audio.dispatchEvent(new Event('loadedmetadata'))
    expect(audio.currentTime).toBe(42)
    expect(audio.play).not.toHaveBeenCalled()
    expect(localStorage.getItem(SESSION_KEY)).not.toContain(remote.name)
  })

  it('ignores a held authorization after the user starts a local track', async () => {
    save([jellyfinTrackReference(remote.id), tracks[0]], 0)
    let reply!: (value: Response) => void
    const fetcher = vi.fn<typeof fetch>(
      () =>
        new Promise((resolve) => {
          reply = resolve
        })
    )
    start(fetcher)
    const signal = fetcher.mock.calls[0][1]?.signal
    await controller.next()
    expect(signal?.aborted).toBe(true)
    reply(Response.json(remote))
    await settle()
    expect(state.active?.id).toBe('one')
    expect(audio.getAttribute('src')).toBe('/api/tracks/one/stream')
    expect(state.queue.queue[0].remoteState).toBe('unverified')
  })

  it.each([401, 403, 404])(
    'retains the saved position and local occurrences after access returns %s',
    async (status) => {
      save([tracks[0], jellyfinTrackReference(remote.id), tracks[0]], 1)
      start(vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status })))
      await settle()
      expect(state.active?.title).toBe('Jellyfin track')
      expect(state.queue.currentIndex).toBe(1)
      expect(state.queue.queue).toHaveLength(3)
      expect(audio.getAttribute('src')).toBeNull()
      expect(state.feedback.actions).toEqual(['retry', 'skip', 'remove'])
      expect(JSON.parse(localStorage.getItem(SESSION_KEY)!).positionMilliseconds).toBe(42000)
      await controller.next()
      expect(state.active?.id).toBe('one')
      expect(state.queue.currentIndex).toBe(2)
      expect(audio.paused).toBe(false)
    }
  )

  it('redacts an in-memory Jellyfin track when access is revoked in the foreground', async () => {
    start(vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 403 })))
    await controller.select([mobileJellyfinTrack(remote), tracks[0]], 0)
    expect(state.active?.title).toBe(remote.name)
    controller.refreshRemoteAccess()
    expect(state.active?.title).toBe('Jellyfin track')
    await settle()
    expect(audio.getAttribute('src')).toBeNull()
    expect(audio.paused).toBe(true)
    expect(state.queue.queue[1].id).toBe('one')
  })

  it('keeps local audio playing when the connection goes offline', async () => {
    const fetcher = vi.fn<typeof fetch>()
    start(fetcher)
    await controller.select([tracks[0], mobileJellyfinTrack(remote)], 0)
    controller.offline()
    expect(audio.pause).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
    expect(state.queue.queue[1].title).toBe('Jellyfin track')
    expect(state.active?.id).toBe('one')
  })

  it('can start track 501 within a bounded playback window', async () => {
    start()
    const library = Array.from({ length: 510 }, (_, i) => ({ ...tracks[0], id: String(i) }))
    await controller.select(library, 500)
    expect(state.queue.queue).toHaveLength(10)
    expect(state.active?.id).toBe('500')
    await controller.next()
    expect(state.active?.id).toBe('501')
  })

  it('preserves queue occurrences and disposes media listeners', async () => {
    start()
    await controller.select([tracks[0], tracks[0], tracks[1]], 1)
    controller.remove(0)
    expect(state.queue.currentIndex).toBe(0)
    expect(state.active?.id).toBe('one')
    controller.remove(0)
    expect(state.active).toBeNull()
    controller.dispose()
    const heading = state.feedback.heading
    audio.dispatchEvent(new Event('waiting'))
    expect(state.feedback.heading).toBe(heading)
    expect(state.ready).toBe(false)
  })
})
