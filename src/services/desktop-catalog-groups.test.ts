import { expect, it, vi } from 'vitest'

import type { GroupPage, GroupWindow } from './catalog-groups'
import { queryGroupedCatalog } from './desktop-catalog-groups'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('./native-command', () => ({ invoke }))

const query: GroupWindow = {
  q: 'an artist',
  view: 'tracks',
  sourceIds: ['local', 'remote'],
  collapse: true,
  sort: 'default',
  direction: 'asc',
  limit: 100,
  offset: 0,
}
const page: GroupPage = {
  revision: 11,
  items: [],
  total: 0,
  indexing: false,
  sourceUnavailable: false,
  collapse: true,
  collection: null,
}

it('validates each exact first page and uses a full reply when its revision changes', async () => {
  invoke.mockReset().mockResolvedValue(page)
  for (const view of ['tracks', 'albums', 'artists'] as const) {
    await queryGroupedCatalog({ ...query, view }, 'visit')
    expect(invoke.mock.lastCall?.[1]).not.toHaveProperty('knownRevision')
  }
  invoke.mockResolvedValueOnce(null)
  expect(await queryGroupedCatalog(query, 'visit')).toBe(page)
  expect(invoke.mock.lastCall?.[1]).toEqual({ query, knownRevision: 11 })
  const refreshed = { ...page, revision: 19 }
  invoke.mockResolvedValueOnce(refreshed).mockResolvedValueOnce(null)
  expect(await queryGroupedCatalog(query, 'visit')).toBe(refreshed)
  expect(await queryGroupedCatalog(query, 'visit')).toBe(refreshed)
  expect(invoke.mock.lastCall?.[1]).toEqual({ query, knownRevision: 19 })
})

it('keeps changed filters, windows, source sessions and partial responses out of reuse', async () => {
  invoke.mockReset().mockResolvedValue(page)
  for (const change of [
    { q: 'other' },
    { sourceIds: ['local'] },
    { collapse: false },
    { direction: 'desc' as const },
    { limit: 1 },
    { offset: 100 },
    { collection: { kind: 'artist' as const, id: 'a' } },
  ]) {
    await queryGroupedCatalog(query, 'filter')
    await queryGroupedCatalog({ ...query, ...change }, 'filter')
    expect(invoke.mock.lastCall?.[1]).not.toHaveProperty('knownRevision')
  }
  for (const flags of [{ indexing: true }, { sourceUnavailable: true }]) {
    invoke.mockResolvedValueOnce({ ...page, ...flags })
    await queryGroupedCatalog(query, 'partial')
    await queryGroupedCatalog(query, 'partial')
    expect(invoke.mock.lastCall?.[1]).not.toHaveProperty('knownRevision')
  }
  await queryGroupedCatalog(query, 'new session')
  expect(invoke.mock.lastCall?.[1]).not.toHaveProperty('knownRevision')
})

it('joins concurrent reads while keeping an older reply out of the new session', async () => {
  let finish!: (page: GroupPage) => void
  invoke
    .mockReset()
    .mockReturnValueOnce(
      new Promise<GroupPage>((resolve) => {
        finish = resolve
      })
    )
    .mockResolvedValueOnce({ ...page, revision: 21 })
  const pending = queryGroupedCatalog(query, 'before refresh')
  expect(queryGroupedCatalog(query, 'before refresh')).toBe(pending)
  await queryGroupedCatalog(query, 'after refresh')
  finish(page)
  await pending
  invoke.mockResolvedValueOnce(null)
  expect((await queryGroupedCatalog(query, 'after refresh')).revision).toBe(21)
  expect(invoke).toHaveBeenCalledTimes(3)
})
