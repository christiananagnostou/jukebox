import { describe, expect, it, vi } from 'vitest'

import { jellyfinDestination, trackMetadataDestinations } from '../services/library-destination'
import { MUSIC_SCOPE_STORAGE_KEY } from '../services/music-sources'
import { LibraryController } from './library'
import { initialLibrary, mobileJellyfinTrack } from './model'
import type { LibraryModel, View } from './model'

const sourceId = 'jf_1234567890abcdef_a1'
const library = { id: 'a1', sourceId, name: 'Fixture library' }
const album = `${sourceId}_aa`
const artist = `${sourceId}_ab`
const item = {
  id: album,
  name: 'Remote album',
  kind: 'albums' as const,
  artist: 'Remote artist',
  album: 'Remote album',
  duration: '2:00',
  trackNumber: 1,
}
const remotePage = (kind: View, name = 'Remote result') =>
  Response.json({
    items: [{ ...item, id: kind === 'tracks' ? `${sourceId}_a0` : kind === 'artists' ? artist : album, kind, name }],
    total: 1,
  })
const local = {
  kind: 'albums',
  id: 'album_a',
  name: 'Local album',
  artist: 'Local artist',
  copies: [{ id: 'local-album', sourceId: 'local' }],
}
const remote = { ...item, copies: [{ id: album, sourceId }] }
const localPage = () => Response.json({ items: [local], total: 1, revision: 1, collapse: false })
const mixedPage = () => Response.json({ items: [local, remote], total: 2, revision: 2, collapse: false })
const selectedIds = (state: LibraryModel) =>
  state.sections.flatMap(({ source }) => (source.kind === 'grouped' ? source.sources.map(({ id }) => id) : [source.id]))

const requestUrl = (path: RequestInfo | URL) => new URL(String(path), 'https://fixture.example.test')
function remoteKeys(state: LibraryModel) {
  const read = state.sections.find((section) => section.source.id === 'grouped')?.read
  return read && 'page' in read ? read.page?.rows.map(({ key }) => key).filter((key) => key === album) : undefined
}

describe('mobile Jellyfin browsing', () => {
  it('renders local rows while discovery is held, then joins the same search without rereading local music', async () => {
    let discover!: (response: Response) => void
    const discovery = new Promise<Response>((resolve) => {
      discover = resolve
    })
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (path) => {
      const url = requestUrl(path)
      return url.pathname === '/api/jellyfin/libraries'
        ? discovery
        : url.pathname === '/api/catalog/groups/local'
          ? localPage()
          : mixedPage()
    })
    const state = initialLibrary()
    const controller = new LibraryController(state, fetcher)
    const initial = controller.initialize()
    await vi.waitFor(() => expect(state.sections[0]?.read.state).toBe('ready'))
    expect(selectedIds(state)).toEqual(['local'])
    state.search = 'shared query'
    await controller.search()
    discover(Response.json([library]))
    await initial
    expect(selectedIds(state)).toEqual(['local', sourceId])
    expect(remoteKeys(state)).toEqual([album])
    const urls = fetcher.mock.calls.map(([path]) => requestUrl(path))
    expect(
      urls.filter((url) => url.pathname === '/api/catalog/groups/local' && url.searchParams.get('q') === 'shared query')
    ).toHaveLength(1)
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
      q: 'shared query',
      sourceIds: ['local', sourceId],
    })
  })

  it('uses exact cross-scope collection references and retains the saved scope and catalog query', async () => {
    const scope = { kind: 'selected', sourceIds: ['local'] }
    const storage = { getItem: vi.fn().mockReturnValue(JSON.stringify(scope)), setItem: vi.fn() }
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (path) => {
      const url = requestUrl(path)
      if (url.pathname === '/api/jellyfin/libraries') return Response.json([library])
      if (url.pathname === '/api/catalog/groups/local') return localPage()
      if (url.pathname === '/api/catalog/groups') return mixedPage()
      return remotePage(url.searchParams.get('kind') as View)
    })
    const state = initialLibrary()
    const controller = new LibraryController(state, fetcher, () => {}, storage)
    await controller.initialize()
    expect(storage.getItem).toHaveBeenCalledWith(MUSIC_SCOPE_STORAGE_KEY)
    expect(selectedIds(state)).toEqual(['local'])
    state.search = 'keep me'
    await controller.search()
    for (const [kind, id, key] of [
      ['album', album, 'aa'],
      ['artist', artist, 'ab'],
    ] as const) {
      await controller.openCollection(jellyfinDestination(kind, id)!, item.name)
      expect(selectedIds(state)).toEqual([sourceId])
      const last = fetcher.mock.calls.at(-1)!
      expect(last[1]?.cache).toBe('no-store')
      expect(requestUrl(last[0]).searchParams.get(kind)).toBe(key)
      expect(requestUrl(last[0]).searchParams.get('search')).toBe('')
      await controller.back()
      expect(selectedIds(state)).toEqual(['local'])
      expect(state.query).toBe('keep me')
    }
    await controller.selectScope({ kind: 'selected', sourceIds: ['local', sourceId] })
    expect(storage.setItem).toHaveBeenCalledWith(
      MUSIC_SCOPE_STORAGE_KEY,
      JSON.stringify({ kind: 'selected', sourceIds: ['local', sourceId] })
    )
  })

  it.each([200, 401, 403])('ignores superseded provider results (status=%i)', async (status) => {
    let finish!: (response: Response) => void
    const delayed = new Promise<Response>((resolve) => {
      finish = resolve
    })
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (path, init) => {
      const url = requestUrl(path)
      if (url.pathname === '/api/jellyfin/libraries') return Response.json([library])
      if (url.pathname === '/api/catalog/groups/local') return localPage()
      if (url.pathname === '/api/catalog/groups' && JSON.parse(String(init?.body)).q === 'new') return mixedPage()
      return delayed
    })
    const state = initialLibrary()
    const lost = vi.fn()
    const controller = new LibraryController(state, fetcher, lost)
    const pending = controller.initialize()
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3))
    state.search = 'new'
    await controller.search()
    finish(status === 200 ? Response.json({ items: [], total: 0 }) : new Response(null, { status }))
    await pending
    expect(lost).not.toHaveBeenCalled()
    expect(remoteKeys(state)).toEqual([album])
  })

  it('removes a denied account while keeping confirmed local results usable', async () => {
    let expired = false
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (path) => {
      const url = requestUrl(path)
      if (url.pathname === '/api/jellyfin/libraries') return Response.json([library])
      if (url.pathname === '/api/catalog/groups/local') return localPage()
      return expired ? new Response(null, { status: 401 }) : mixedPage()
    })
    const state = initialLibrary()
    const lost = vi.fn()
    const controller = new LibraryController(state, fetcher, lost)
    await controller.initialize()
    expect(remoteKeys(state)).toEqual([album])
    expired = true
    await controller.refresh()
    expect(lost).toHaveBeenCalledOnce()
    expect(selectedIds(state)).toEqual(['local'])
    expect(state.sections[0]?.read.state).toBe('ready')
  })

  it.each([200, 401])(
    'rejects a late response after the same source is removed and restored (status=%i)',
    async (status) => {
      let deliver!: (response: Response) => void
      const stale = new Promise<Response>((resolve) => {
        deliver = resolve
      })
      let includeLibrary = true
      let remoteReads = 0
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async (path) => {
        const url = requestUrl(path)
        if (url.pathname === '/api/jellyfin/libraries') return Response.json(includeLibrary ? [library] : [])
        if (url.pathname === '/api/catalog/groups/local') return localPage()
        return remoteReads++ === 0 ? stale : mixedPage()
      })
      const state = initialLibrary()
      const lost = vi.fn()
      const controller = new LibraryController(state, fetcher, lost)
      const initial = controller.initialize()
      await vi.waitFor(() => expect(remoteReads).toBe(1))
      includeLibrary = false
      await controller.discover()
      expect(remoteKeys(state)).toEqual([])
      includeLibrary = true
      await controller.discover()
      expect(remoteKeys(state)).toEqual([album])
      deliver(status === 200 ? Response.json({ items: [], total: 0 }) : new Response(null, { status }))
      await initial
      expect(remoteKeys(state)).toEqual([album])
      expect(lost).not.toHaveBeenCalled()
    }
  )

  it('retains exact artist and album identities from authorized Jellyfin track metadata', () => {
    const track = mobileJellyfinTrack({
      ...item,
      id: `${sourceId}_a0`,
      kind: 'tracks',
      albumId: album,
      artists: [{ id: artist, name: item.artist }],
    })
    expect(trackMetadataDestinations(track)).toEqual({
      artist: jellyfinDestination('artist', artist),
      album: jellyfinDestination('album', album),
    })
    const wrongLibrary = mobileJellyfinTrack({
      ...item,
      id: `${sourceId}_a0`,
      kind: 'tracks',
      albumId: 'jf_1234567890abcdef_a2_aa',
    })
    expect(trackMetadataDestinations(wrongLibrary).album).toBeUndefined()
  })
})
