import { describe, expect, it, vi } from 'vitest'
import { LibraryController } from './library'
import { initialLibrary } from './model'
import type { LibraryModel } from './model'

const album = (name: string) => ({
  name,
  value: name,
  artist: 'Various Artists',
  artistValue: '',
  date: '',
  trackCount: 2,
  isCompilation: true,
})
const page = (name: string, revision = 1, total = 1, offline = false) =>
  Response.json({ items: [album(name)], total, revision }, { headers: { 'x-jukebox-offline': String(offline) } })
const songs = (start: number, count: number, cursor = '', revision = '1') =>
  Response.json(
    Array.from({ length: count }, (_, index) => ({ id: String(start + index), title: `Song ${start + index}` })),
    {
      headers: { 'x-jukebox-catalog-revision': revision, 'x-jukebox-next-cursor': cursor },
    }
  )

function local(state: LibraryModel) {
  const read = state.sections.find((section) => section.source.id === 'local')?.read
  return read && 'page' in read ? read.page : undefined
}

function setup(readLocal: (url: URL) => Response | Promise<Response>) {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (path) => {
    const url = new URL(String(path), 'https://fixture.example.test')
    return url.pathname === '/api/jellyfin/libraries' ? Response.json([]) : readLocal(url)
  })
  const state = initialLibrary()
  return { state, fetcher, controller: new LibraryController(state, fetcher) }
}

describe('mobile library', () => {
  it('opens exact compilation tracks with an independent search and restores the catalog query on Back', async () => {
    const { state, controller, fetcher } = setup((url) =>
      url.pathname === '/api/albums' ? page('Compilation') : songs(0, 2)
    )
    state.search = 'old filter'
    await controller.initialize()
    await controller.search()
    expect(local(state)?.rows[0]?.key).toContain('Compilation')
    await controller.openCollection({ kind: 'album', album: 'Compilation' }, 'Compilation')
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe('/api/tracks?limit=50&q=&album=Compilation&compilation=true')
    expect(state.search).toBe('')
    state.search = 'in album'
    await controller.search()
    await controller.back()
    expect(state.view).toBe('albums')
    expect(state.search).toBe('old filter')
    expect(state.query).toBe('old filter')
  })

  it.each([false, true])('ignores a late result after navigation (failure=%s)', async (failure) => {
    let finish!: (value: Response) => void
    let fail!: (reason: Error) => void
    const deferred = new Promise<Response>((resolve, reject) => {
      finish = resolve
      fail = reject
    })
    const { state, controller, fetcher } = setup((url) =>
      url.pathname === '/api/albums' ? deferred : Response.json({ items: [], total: 0, revision: 1 })
    )
    const initial = controller.initialize()
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    await controller.navigate('artists')
    if (failure) fail(new Error('Old error'))
    else finish(page('Old view'))
    await initial
    expect(state.view).toBe('artists')
    expect(state.sections[0]?.read.state).toBe('ready')
    expect(local(state)?.rows).toEqual([])
  })

  it.each([true, false])('restarts a changed page without mixing revisions (stale cursor=%s)', async (conflict) => {
    let revision = 1
    const { state, controller } = setup((url) => {
      if (url.searchParams.has('cursor')) {
        revision = 2
        return conflict ? new Response(null, { status: 409 }) : songs(90, 1, '', '2')
      }
      return revision === 1 ? songs(1, 3, 'continuation') : songs(99, 1, '', '2')
    })
    state.view = 'tracks'
    await controller.initialize()
    await vi.waitFor(async () => {
      await controller.nextPage('local')
      expect(local(state)?.rows.map((row) => row.key)).toEqual(['99'])
    })
    expect(local(state)?.revision).toBe('2')
  })

  it('exposes cached offline results and keeps rows while refresh waits', async () => {
    let deliver!: (value: Response) => void
    const refresh = new Promise<Response>((resolve) => {
      deliver = resolve
    })
    let reads = 0
    const { state, controller } = setup(() => (reads++ === 0 ? page('Offline', 1, 1, true) : refresh))
    await controller.initialize()
    expect(local(state)?.offline).toBe(true)
    const updating = controller.refresh()
    expect(state.sections[0]?.read.state).toBe('refreshing')
    expect(local(state)?.rows[0]?.key).toContain('Offline')
    deliver(page('Online', 2))
    await updating
    expect(local(state)?.offline).toBe(false)
    expect(local(state)?.revision).toBe('2')
  })

  it.each([false, true])('keeps a submitted search during paging and refresh (refresh=%s)', async (refresh) => {
    const { state, controller, fetcher } = setup((url) =>
      url.searchParams.get('offset') === '1' ? page('Second', 1, 2) : page('First', 1, 2)
    )
    await controller.initialize()
    state.search = 'committed'
    await controller.search()
    state.search = 'draft'
    if (refresh) await controller.refresh()
    else await controller.nextPage('local')
    const localRequests = () =>
      fetcher.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/albums'))
    expect(localRequests().at(-1)).toBe(`/api/albums?limit=50&q=committed&offset=${refresh ? 0 : 1}`)
    expect(state.search).toBe('draft')
    await controller.search()
    expect(localRequests().at(-1)).toBe('/api/albums?limit=50&q=draft&offset=0')
  })

  it('loads beyond the checkpoint bound and selects the intended identity, independent of the rendered window', async () => {
    const total = 650
    const { state, controller } = setup((url) => {
      const index = Number(url.searchParams.get('cursor') || '0')
      return songs(index, 50, index + 50 < total ? String(index + 50) : '')
    })
    state.view = 'tracks'
    await controller.initialize()
    while (local(state)?.next) await controller.nextPage('local')
    expect(local(state)?.rows).toHaveLength(total)
    const current = state.generation
    for (const index of [0, 49, 499, 500, 649]) {
      const selection = controller.playbackSelection(current, 'local', String(index))
      expect(selection).toBeDefined()
      expect(selection!.tracks.length).toBeLessThanOrEqual(500)
      expect(selection!.tracks[selection!.index].id).toBe(String(index))
      expect(selection!.tracks.slice(selection!.index, selection!.index + 2).map((track) => track.id)).toEqual(
        index + 1 === total ? [String(index)] : [String(index), String(index + 1)]
      )
    }
    await controller.navigate('albums')
    expect(controller.playbackSelection(current, 'local', '500')).toBeUndefined()
  })
})
