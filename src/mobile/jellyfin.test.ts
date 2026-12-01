import { describe, expect, it, vi } from 'vitest'
import { LibraryController } from './library'
import { initialLibrary } from './model'

const id = 'jf_1234567890abcdef_a1_aa'
const item = {
  id,
  name: 'Synthetic album',
  kind: 'albums',
  artist: 'Synthetic artist',
  album: 'Synthetic album',
  duration: '2:00',
  trackNumber: 1,
}
describe('mobile Jellyfin source', () => {
  it('keeps local libraries separate, scopes album tracks, and preserves display labels', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([{ id: 'a1', name: 'Synthetic music' }]))
      .mockResolvedValueOnce(Response.json({ items: [item], total: 1 }))
      .mockResolvedValueOnce(Response.json({ items: [{ ...item, kind: 'tracks' }], total: 1 }))
      .mockResolvedValueOnce(Response.json({ items: [], total: 0, revision: 1 }))
    const state = initialLibrary()
    const controller = new LibraryController(state, fetcher)
    await controller.selectSource('jellyfin')
    expect(state.albums[0].name).toBe('Synthetic album')
    await controller.navigate('tracks', '', id)
    expect(state.albumLabel).toBe('Synthetic album')
    expect(state.tracks[0].id).toBe(id)
    const request = new URL(String(fetcher.mock.calls[2][0]), 'https://music.example.test')
    expect(request.searchParams.get('album')).toBe('aa')
    expect(request.searchParams.get('library')).toBe('a1')
    expect(fetcher.mock.calls[2][1]?.cache).toBe('no-store')
    await controller.selectSource('local')
    expect(state.tracks).toEqual([])
    expect(String(fetcher.mock.calls[3][0])).toContain('/api/albums?')
  })
  it('does not let late discovery overwrite a different source', async () => {
    let resolve!: (value: Response) => void
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise((done) => (resolve = done)))
      .mockResolvedValueOnce(Response.json({ items: [], total: 0, revision: 1 }))
    const state = initialLibrary()
    const controller = new LibraryController(state, fetcher)
    const pending = controller.selectSource('jellyfin')
    await controller.selectSource('local')
    resolve(Response.json([{ id: 'a1', name: 'Old server' }]))
    await pending
    expect(state.source).toBe('local')
    expect(state.musicLibraries).toEqual([])
    expect(state.error).toBe('')
  })
  it('shows actionable expired-session errors and clears old results', async () => {
    const state = initialLibrary()
    state.musicLibrary = 'a1'
    state.source = 'jellyfin'
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 401 }))
    const accessLost = vi.fn()
    await new LibraryController(state, fetcher, accessLost).load()
    expect(state.error).toContain('Sign in again')
    expect(accessLost).toHaveBeenCalledOnce()
    expect(state.loading).toBe(false)
    expect(state.albums).toEqual([])
  })
  it('discards a denied response from an earlier browse generation', async () => {
    let reply!: (value: Response) => void
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            reply = resolve
          })
      )
      .mockResolvedValueOnce(Response.json({ items: [], total: 0, revision: 3 }))
    const accessLost = vi.fn()
    const state = initialLibrary()
    const controller = new LibraryController(state, fetcher, accessLost)
    const loading = controller.selectSource('jellyfin')
    await controller.selectSource('local')
    reply(new Response(null, { status: 401 }))
    await loading
    expect(accessLost).not.toHaveBeenCalled()
    expect(state.error).toBe('')
  })
})
