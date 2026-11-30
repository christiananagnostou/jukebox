import { describe, expect, it, vi } from 'vitest'
import { LibraryController } from './library'
import { initialLibrary } from './model'

const page = (name: string, revision = 1) =>
  Response.json({
    items: [{ name, value: name, artist: 'Various Artists', artistValue: '', date: '', trackCount: 2 }],
    total: 1,
    revision,
  })
describe('mobile HTTP library controller', () => {
  it('defaults to albums and preserves exact compilation queries', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page('Compilation'))
      .mockResolvedValueOnce(Response.json([]))
    const s = initialLibrary()
    const controller = new LibraryController(s, fetcher)
    await controller.load()
    expect(s.albums[0].name).toBe('Compilation')
    await controller.navigate('tracks', s.albums[0].artistValue, s.albums[0].value)
    expect(String(fetcher.mock.calls[1][0])).toContain('album=Compilation')
    expect(String(fetcher.mock.calls[1][0])).not.toContain('artist=')
  })
  it('ignores late failures and successes after another navigation', async () => {
    let fail!: (error: Error) => void
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = reject
          })
      )
      .mockResolvedValueOnce(Response.json({ items: [], total: 0, revision: 1 }))
    const s = initialLibrary()
    const controller = new LibraryController(s, fetcher)
    const first = controller.load()
    await controller.navigate('artists')
    fail(new Error('Old error'))
    await first
    expect(s.view).toBe('artists')
    expect(s.error).toBe('')
    expect(s.loading).toBe(false)
  })
  it('restarts a stale cursor without mixing catalog revisions', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 409 }))
      .mockResolvedValueOnce(Response.json([], { headers: { 'x-jukebox-catalog-revision': '2' } }))
    const s = initialLibrary()
    Object.assign(s, { view: 'tracks', cursor: 'old', revision: '1' })
    await new LibraryController(s, fetcher).load(true)
    expect(s.revision).toBe('2')
    expect(String(fetcher.mock.calls[1][0])).not.toContain('cursor=')
  })
  it('offers offline results without treating their revision as authoritative', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ items: [], total: 0, revision: 1 }, { headers: { 'x-jukebox-offline': 'true' } })
      )
      .mockResolvedValueOnce(page('Online', 2))
    const revision = vi.fn()
    const s = initialLibrary()
    const controller = new LibraryController(s, fetcher, revision)
    await controller.load()
    expect(s.offline).toBe(true)
    expect(revision).not.toHaveBeenCalled()

    await controller.load()
    await controller.load()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(s.offline).toBe(false)
    expect(revision.mock.calls).toEqual([['2'], ['2']])
  })

  it.each([false, true])('keeps the submitted search when fetching more (refresh=%s)', async (refresh) => {
    const first = { ...(await page('First').json()), total: 2 }
    const next = await page('Next').json()
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(next))
      .mockResolvedValueOnce(page('Submitted'))
    const s = initialLibrary()
    const controller = new LibraryController(s, fetcher)
    s.search = 'committed'
    await controller.load()
    s.search = 'draft'
    await controller.load(!refresh, refresh)
    expect(String(fetcher.mock.calls[1][0])).toBe(`/api/albums?limit=50&q=committed&offset=${refresh ? 0 : 1}`)
    expect(s.search).toBe('draft')
    await controller.load()
    expect(String(fetcher.mock.calls[2][0])).toBe('/api/albums?limit=50&q=draft&offset=0')
  })
})
