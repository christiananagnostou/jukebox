import { describe, expect, it, vi } from 'vitest'

import type { Song } from '~/App'
import type { JellyfinItem } from '~/jellyfin/model'

import {
  captureCatalogContinuation,
  captureMixedContinuation,
  MAX_PLAYBACK_CONTEXT_TRACKS,
  readCatalogContinuation,
} from './catalog-continuation'
import type { GroupPage, GroupQuery, GroupWindow } from './catalog-groups'
import type { TrackPageFetcher } from './library-client'

const song = (index: number) => ({ id: `track-${index}` }) as Song
const local = { kind: 'local', query: { direction: 'desc', q: 'concert', sort: 'title' }, revision: 5 } as const
const jellyfin = {
  kind: 'jellyfin',
  query: {
    library: 'a1',
    sourceId: 'jf_aa10aa10aa10aa10_a1',
    kind: 'tracks',
    album: '',
    artist: '',
    search: 'concert',
  },
} as const

describe('catalog playback continuation', () => {
  it('keeps the captured source and order through multiple invisible pages', async () => {
    for (const order of [local, jellyfin]) {
      for (const first of [0, 100, 540]) {
        const total = 821
        const seed = Array.from({ length: 100 }, (_, index) => song(first + index))
        let plan = captureCatalogContinuation(order, total, first, seed)
        const selected = [...seed]
        while (plan) {
          const offset = plan.offset - 1
          const readLocal = vi.fn<TrackPageFetcher>(async (query) => ({
            total,
            revision: 5,
            items: Array.from({ length: query.limit }, (_, index) => song(offset + index)),
          }))
          const readJellyfin = vi.fn(async (query: { offset: number; limit: number }) => ({
            total,
            items: Array.from({ length: query.limit }, (_, index) => ({ id: song(offset + index).id }) as JellyfinItem),
          }))
          const page = await readCatalogContinuation(plan, selected.length, { readLocal, readJellyfin })
          expect(page.state).toBe('page')
          if (page.state !== 'page') throw new Error('Expected more tracks')
          const query = expect.objectContaining({ ...order.query, offset })
          if (order.kind === 'local') {
            expect(readLocal).toHaveBeenCalledExactlyOnceWith(query)
            expect(readJellyfin).not.toHaveBeenCalled()
          } else {
            expect(readJellyfin).toHaveBeenCalledExactlyOnceWith(query)
            expect(readLocal).not.toHaveBeenCalled()
          }
          selected.push(...page.songs)
          plan = page.next
        }
        expect(selected.map(({ id }) => id)).toEqual(
          Array.from({ length: total - first }, (_, index) => song(first + index).id)
        )
      }
    }
  })

  it('rejects boundary drift even at the same total and keeps the native limit', async () => {
    const total = 200
    const plan = captureCatalogContinuation(local, total, 0, [song(0)])!
    for (const revision of [4, 5]) {
      for (const anchor of [song(0), song(9)]) {
        const readLocal: TrackPageFetcher = async () => ({ total, revision, items: [anchor, song(1)] })
        const attempt = readCatalogContinuation(plan, MAX_PLAYBACK_CONTEXT_TRACKS - 1, { readLocal })
        if (anchor.id === plan.anchor && revision === local.revision) {
          expect(await attempt).toMatchObject({ state: 'page', songs: [song(1)], next: { offset: 2 } })
        } else {
          await expect(attempt).rejects.toThrow('library changed')
        }
      }
    }
    const fail = vi.fn()
    expect(await readCatalogContinuation(plan, MAX_PLAYBACK_CONTEXT_TRACKS, { readLocal: fail })).toEqual({
      state: 'finished',
      reason: 'limit',
    })
    expect(fail).not.toHaveBeenCalled()
  })

  it('requires the indexed Jellyfin revision even when the count and anchor are unchanged', async () => {
    const total = 2
    for (const captured of [undefined, 7, 8]) {
      const plan = captureCatalogContinuation({ ...jellyfin, revision: captured }, total, 0, [song(0)])!
      for (const revision of [undefined, 7, 8]) {
        const readJellyfin = async () => ({
          total,
          revision,
          items: [song(0), song(1)] as unknown as JellyfinItem[],
        })
        const attempt = readCatalogContinuation(plan, 1, { readJellyfin })
        if (captured === revision) await expect(attempt).resolves.toMatchObject({ state: 'page' })
        else await expect(attempt).rejects.toThrow('library changed')
      }
    }
  })
})

const localTrack = (i: number) => ({ id: `local-${i}` }) as Song
const remoteTrack = (i: number) => ({ id: `jf_aa10aa10aa10aa10_a1_${i.toString(16)}` }) as Song
const tracks = (start: number, count: number, make: (index: number) => Song) =>
  Array.from({ length: count }, (_, index) => make(start + index))

describe('combined catalog playback', () => {
  it('keeps the exact mixed order across read windows for both balanced and exhausted sources', async () => {
    for (const [localCount, remoteCount] of [
      [1, 403],
      [333, 4],
      [200, 288],
      [123, 123],
    ]) {
      const expected = Array.from({ length: Math.max(localCount, remoteCount) }, (_, i) => [
        ...(i < localCount ? [localTrack(i)] : []),
        ...(i < remoteCount ? [remoteTrack(i)] : []),
      ]).flat()
      const sources = [
        { id: 'local', total: localCount, order: local },
        { id: 'remote', total: remoteCount, order: jellyfin },
      ]
      const readLocal = vi.fn<TrackPageFetcher>(async ({ offset = 0, limit }) => ({
        total: localCount,
        revision: 5,
        items: tracks(offset, limit, localTrack),
      }))
      const readJellyfin = vi.fn(async ({ offset, limit }: { offset: number; limit: number }) => ({
        total: remoteCount,
        items: tracks(offset, limit, remoteTrack) as unknown as JellyfinItem[],
      }))
      for (const start of [0, 1, 114, expected.length - 2]) {
        const songs = expected.slice(start, start + (start % 5) + 1)
        let plan = captureMixedContinuation(sources, start, songs)
        while (plan) {
          const page = await readCatalogContinuation(plan, songs.length, { readLocal, readJellyfin })
          if (page.state !== 'page') throw new Error('Expected another page')
          songs.push(...page.songs)
          plan = page.next
        }
        expect(songs.map(({ id }) => id)).toEqual(expected.slice(start).map(({ id }) => id))
      }
      expect([...readLocal.mock.calls, ...readJellyfin.mock.calls].every(([query]) => query.limit <= 100)).toBe(true)
    }
  })

  it('checks a boundary on both sources when the other source was the last played row', async () => {
    const sources = [
      { id: 'local', total: 2, order: local },
      { id: 'remote', total: 2, order: jellyfin },
    ]
    const readLocal = vi.fn<TrackPageFetcher>(async () => ({
      total: 2,
      revision: 5,
      items: [localTrack(0), localTrack(1)],
    }))
    const readJellyfin = vi.fn(async () => ({
      total: 2,
      items: [remoteTrack(0), remoteTrack(1)] as unknown as JellyfinItem[],
    }))
    for (const caseKind of ['local', 'remote']) {
      const seed = caseKind === 'local' ? [localTrack(9), remoteTrack(0)] : [localTrack(0), remoteTrack(9)]
      const plan = captureMixedContinuation(sources, 0, seed)!
      await expect(readCatalogContinuation(plan, seed.length, { readLocal, readJellyfin })).rejects.toThrow(
        'library changed'
      )
    }
  })
})

describe('grouped catalog playback', () => {
  const query: GroupQuery = {
    ...local.query,
    view: 'tracks',
    collapse: true,
    sourceIds: ['local', jellyfin.query.sourceId],
  }
  const order = { kind: 'grouped', revision: 25, query } as const
  const response = (visible: Song[], revision = order.revision): GroupPage => ({
    items: visible.map((track) => ({
      kind: 'tracks',
      id: track.id,
      copies: [{ id: track.id, sourceId: 'local' }],
      track,
    })),
    total: visible.length,
    revision,
    indexing: false,
    collapse: true,
    sourceUnavailable: false,
    collection: null,
  })

  it('retains a pinned physical track and follows the captured visible order through page boundaries', async () => {
    for (let seed = 1; seed <= 128; seed++) {
      const next = (value: number) => (Math.imul(value, 1664525) + 1013904223) >>> 0
      let random = next(seed)
      const remoteOnly = Array.from({ length: (random % 349) + 2 }, () => {
        random = next(random)
        return random >>> 31 === 1
      })
      const initialOffset = next(random) % 301
      const visible = remoteOnly.map((remote, index) => (remote ? remoteTrack(index) : localTrack(index)))
      const start = initialOffset % (visible.length - 1)
      const pinned = remoteTrack(999)
      const chosen = [pinned]
      let continuation = captureCatalogContinuation(order, visible.length, start, chosen)
      const all = response(visible)
      const readGrouped = vi.fn(async (window: GroupWindow) => {
        expect(window).toMatchObject(query)
        return { ...all, items: all.items.slice(window.offset, window.offset + window.limit) }
      })
      while (continuation) {
        const page = await readCatalogContinuation(continuation, chosen.length, { readGrouped })
        if (page.state !== 'page') throw new Error('Expected a continuation page.')
        chosen.push(...page.songs)
        continuation = page.next
      }
      expect(chosen.map(({ id }) => id)).toEqual([pinned, ...visible.slice(start + 1)].map(({ id }) => id))
    }
  })

  it('rejects a changed revision even when the count stays the same', async () => {
    const visible = [localTrack(0), remoteTrack(1)]
    const plan = captureCatalogContinuation(order, visible.length, 0, visible.slice(0, 1))!
    const page = response(visible)
    await expect(
      readCatalogContinuation(plan, 1, {
        readGrouped: async () => ({ ...page, revision: 27, items: page.items.slice(1) }),
      })
    ).rejects.toThrow('library changed')
  })
})
