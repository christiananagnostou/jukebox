import { describe, expect, it, vi } from 'vitest'

import type { JellyfinItem, JellyfinQuery } from './model'
import { loadJellyfinAlbum } from './playback'

const track = (index: number): JellyfinItem => ({
  id: `jf_1234567890abcdef_a1_${index.toString(16)}`,
  name: `Track ${index}`,
  kind: 'tracks',
  album: 'Synthetic album',
  artist: `Artist ${index % 2}`,
  duration: '2:00',
  trackNumber: index + 1,
})

describe('complete Jellyfin album playback', () => {
  it('loads every track across windows in server order with the shared album artwork', async () => {
    const fetch = vi.fn(async ({ offset, limit }: JellyfinQuery) => ({
      total: 205,
      items: Array.from({ length: Math.min(limit, 205 - offset) }, (_, i) => track(offset + i)),
    }))
    const songs = await loadJellyfinAlbum('a1', 'ab', 'synthetic-cover', fetch)
    expect(songs).toHaveLength(205)
    expect(songs.map((song) => song.title)).toEqual(Array.from({ length: 205 }, (_, i) => `Track ${i}`))
    expect(songs.every((song) => song.visualsPath === 'synthetic-cover')).toBe(true)
    expect(fetch.mock.calls.map(([query]) => query.offset)).toEqual([0, 100, 200])
    // Compilation albums must include every artist, and ignore browse search filters.
    for (const [query] of fetch.mock.calls)
      expect(query).toMatchObject({ library: 'a1', album: 'ab', kind: 'tracks', search: '', artist: '', limit: 100 })
  })

  it('handles empty albums and refuses incomplete or repeating results', async () => {
    expect(await loadJellyfinAlbum('a1', 'ab', '', async () => ({ items: [], total: 0 }))).toEqual([])
    await expect(loadJellyfinAlbum('a1', 'ab', '', async () => ({ items: [], total: 1 }))).rejects.toThrow(
      'complete album'
    )
    await expect(loadJellyfinAlbum('a1', 'ab', '', async () => ({ items: [track(0)], total: 2 }))).rejects.toThrow(
      'changed'
    )
  })

  it('uses a track cover when the album has no artwork', async () => {
    const item = { ...track(0), artwork: 'synthetic-track-cover' }
    const songs = await loadJellyfinAlbum('a1', 'ab', '', async () => ({ items: [item], total: 1 }))
    expect(songs[0].visualsPath).toBe(item.artwork)
  })

  it('refuses a changed total, an overfilled page, or an album beyond the native context bound', async () => {
    for (const total of [1, 3]) {
      const read = vi
        .fn()
        .mockResolvedValueOnce({ items: [track(0)], total: 2, revision: 5 })
        .mockResolvedValueOnce({ items: [track(1)], total, revision: 5 })
      await expect(loadJellyfinAlbum('a1', 'ab', '', read)).rejects.toThrow('changed')
      expect(read).toHaveBeenCalledTimes(2)
    }
    const impossible = vi.fn(async () => ({ items: [track(0), track(1)], total: 1 }))
    await expect(loadJellyfinAlbum('a1', 'ab', '', impossible)).rejects.toThrow('changed')
    const oversized = vi.fn(async () => ({ items: [track(0)], total: 10_001 }))
    await expect(loadJellyfinAlbum('a1', 'ab', '', oversized)).rejects.toThrow('10,000')
    expect(oversized).toHaveBeenCalledTimes(1)
  })

  it('does not start stale playback when another selection supersedes an in-flight request', async () => {
    let cancelled = false
    const fetch = vi.fn(async () => {
      cancelled = true
      return { items: [track(0)], total: 1 }
    })
    expect(await loadJellyfinAlbum('a1', 'ab', '', fetch, () => cancelled)).toEqual([])
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid context before any requests and propagates recoverable errors', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('Connection ended. Sign in again.')
    })
    await expect(loadJellyfinAlbum('', 'ab', '', fetch)).rejects.toThrow('no longer available')
    expect(fetch).not.toHaveBeenCalled()
    await expect(loadJellyfinAlbum('a1', 'ab', '', fetch)).rejects.toThrow('Sign in again')
  })
})
