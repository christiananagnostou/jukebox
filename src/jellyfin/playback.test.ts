import { describe, expect, it, vi } from 'vitest'

import { readCatalogContinuation } from '~/services/catalog-continuation'

import type { JellyfinItem, JellyfinQuery } from './model'
import { loadJellyfinAlbum } from './playback'

const album = { id: 'jf_1234567890abcdef1234567890abcdef_a1_ab' }
const cover = { ...album, artwork: 'cover' }
const track = (index: number): JellyfinItem => ({
  id: `jf_1234567890abcdef1234567890abcdef_a1_${index.toString(16)}`,
  name: `Track ${index}`,
  kind: 'tracks',
  album: 'Synthetic album',
  artist: `Artist ${index % 2}`,
  duration: '2:00',
  trackNumber: index + 1,
})
const reader = (total: number) =>
  vi.fn(async ({ offset, limit }: JellyfinQuery) => ({
    total,
    revision: 3,
    items: Array.from({ length: Math.min(limit, total - offset) }, (_, i) => track(offset + i)),
  }))

describe('Jellyfin album playback', () => {
  it('reads only through the selected track and continues the exact unfiltered order, including compilation artists', async () => {
    for (const total of [1, 31, 99, 100, 101, 199, 200, 205, 305])
      for (const index of new Set([0, Math.floor(total / 2), total - 1])) {
        const fetch = reader(total)
        const seed = (await loadJellyfinAlbum(cover, fetch, () => false, track(index).id))!
        expect(seed.index).toBe(index)
        expect(fetch).toHaveBeenCalledTimes(1 + Math.floor(index / 100))
        expect(seed.songs.every((song) => song.visualsPath === 'cover')).toBe(true)
        const order = seed.songs.map((song) => song.id)
        let next = seed.continuation
        while (next) {
          const page = await readCatalogContinuation(next, order.length, { readJellyfin: fetch })
          if (page.state !== 'page') throw new Error('Missing album page')
          order.push(...page.songs.map((song) => song.id))
          next = page.next
        }
        expect(order).toEqual(Array.from({ length: total }, (_, i) => track(i).id))
        for (const [query] of fetch.mock.calls)
          expect(query).toMatchObject({
            library: 'a1',
            sourceId: 'jf_1234567890abcdef1234567890abcdef_a1',
            album: 'ab',
            artist: '',
            search: '',
            kind: 'tracks',
          })
      }
  })
  it('keeps legacy session IDs readable without assigning them an account identity', async () => {
    const fetch = reader(1)
    await loadJellyfinAlbum({ id: 'jf_1234567890abcdef_a1_ab' }, fetch)
    expect(fetch.mock.calls[0][0]).toMatchObject({ library: 'a1', album: 'ab' })
    expect(fetch.mock.calls[0][0].sourceId).toBeUndefined()
  })
  it('starts Play album with one page, uses a track cover when needed, and rejects a missing selection', async () => {
    const fetch = reader(305)
    const seed = await loadJellyfinAlbum(cover, fetch)
    expect(seed).toMatchObject({ index: 0, continuation: { offset: 100, total: 305 } })
    expect(fetch).toHaveBeenCalledTimes(1)
    const item = { ...track(0), artwork: 'track-cover' }
    expect((await loadJellyfinAlbum(album, async () => ({ items: [item], total: 1 })))?.songs[0].visualsPath).toBe(
      item.artwork
    )
    await expect(loadJellyfinAlbum(album, reader(3), () => false, 'missing')).rejects.toThrow('no longer in the album')
  })
  it('rejects empty, incomplete, duplicate, oversized and changing album orders', async () => {
    await expect(loadJellyfinAlbum(album, reader(0))).rejects.toThrow('no playable')
    await expect(loadJellyfinAlbum(album, reader(10001))).rejects.toThrow('10,000')
    for (const page of [
      { items: [track(0)], total: 2 },
      { items: [track(0), track(0)], total: 2 },
      { items: [track(0)], total: 0 },
    ])
      await expect(loadJellyfinAlbum(album, async () => page)).rejects.toThrow('changed')
    for (const patch of [{ total: 103 }, { revision: 4 }]) {
      const fetch = reader(102)
      await expect(
        loadJellyfinAlbum(
          album,
          async (q) => ({ ...(await fetch(q)), ...(q.offset && patch) }),
          () => false,
          track(101).id
        )
      ).rejects.toThrow('changed')
    }
  })
  it('cancels superseded reads and reports invalid context and server errors', async () => {
    let cancelled = false
    const fetch = vi.fn(async () => {
      cancelled = true
      return { items: [track(0)], total: 1 }
    })
    expect(await loadJellyfinAlbum(album, fetch, () => cancelled)).toBeUndefined()
    const failed = vi.fn(async () => {
      throw new Error('Sign in again.')
    })
    await expect(loadJellyfinAlbum({ id: 'ab' }, failed)).rejects.toThrow('no longer available')
    expect(failed).not.toHaveBeenCalled()
    await expect(loadJellyfinAlbum(album, failed)).rejects.toThrow('Sign in again')
  })
})
