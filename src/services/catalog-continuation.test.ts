import { describe, expect, it, vi } from 'vitest'

import type { Song } from '~/App'
import type { JellyfinItem } from '~/jellyfin/model'
import {
  captureCatalogContinuation,
  MAX_PLAYBACK_CONTEXT_TRACKS,
  readCatalogContinuation,
} from './catalog-continuation'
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
})
