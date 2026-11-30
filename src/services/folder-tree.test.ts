import { describe, expect, it, vi } from 'vitest'
import type { StorageNode } from '~/App'
import { createFolderTree, FolderTree, folderKey, moveFolderSelection, visibleFolderRows } from './folder-tree'
import type { StorageQuery } from './library-client'

const ROOT: StorageNode = {
  displayPath: '/music/fixture',
  kind: 'root',
  name: 'Fixture',
  relativePath: '',
  rootId: 4,
  trackCount: 3000,
}
const ALBUMS: StorageNode = {
  ...ROOT,
  displayPath: `${ROOT.displayPath}/Albums`,
  kind: 'directory',
  name: 'Albums',
  relativePath: 'Albums',
}
const scope = { direction: 'asc', q: '' } as const

function fixture(query: StorageQuery, revision = 1) {
  const total = query.parent ? 3000 : 1
  const items = query.parent
    ? Array.from({ length: query.limit }, (_, index): StorageNode => {
        const songId = String(query.offset + index)
        return { ...ALBUMS, kind: 'track', name: `Track ${songId}`, relativePath: `Albums/${songId}.flac`, songId }
      })
    : [query.rootId ? ALBUMS : ROOT]
  return { items, total, revision }
}

describe('lazy folder tree', () => {
  it('opens in place, pages only the requested branch, and reopens cached branches', async () => {
    const fetch = vi.fn(async (query: StorageQuery) => fixture(query))
    const tree = new FolderTree(createFolderTree(), fetch)
    await tree.reset(scope)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(visibleFolderRows(tree.state).map(({ depth }) => depth)).toEqual([1])
    await tree.expand(ROOT)
    await tree.expand(ALBUMS)
    expect(
      visibleFolderRows(tree.state)
        .slice(0, 4)
        .map(({ depth }) => depth)
    ).toEqual([1, 2, 3, 3])
    expect(visibleFolderRows(tree.state).at(-1)?.type).toBe('more')
    expect(visibleFolderRows(tree.state)).toHaveLength(103)

    await Promise.all([tree.load(ALBUMS), tree.load(ALBUMS)])
    expect(fetch.mock.calls.map(([query]) => [query.rootId, query.parent, query.offset, query.limit])).toEqual([
      [undefined, '', 0, 100],
      [4, '', 0, 100],
      [4, 'Albums', 0, 100],
      [4, 'Albums', 100, 100],
    ])
    tree.collapse(ROOT)
    expect(visibleFolderRows(tree.state)).toHaveLength(1)
    await tree.expand(ROOT)
    expect(visibleFolderRows(tree.state)).toHaveLength(203)
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('ignores a superseded search response and reloads a changed catalog revision', async () => {
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    let revision = 1
    const tree = new FolderTree(createFolderTree(), async (query) => {
      if (query.q === 'older') await hold
      return fixture(query, revision)
    })
    const oldSearch = tree.reset({ ...scope, q: 'older' })
    await tree.reset({ ...scope, q: 'current' })
    await tree.expand(ROOT)
    revision = 2
    await tree.expand(ALBUMS)
    release()
    await oldSearch
    expect(tree.state.revision).toBe(2)
    expect(visibleFolderRows(tree.state).map(({ type }) => type)).toEqual(['node', 'more'])
    expect(tree.state.expanded[folderKey(ROOT)]).toBe(true)
  })

  it('keeps the parent and siblings visible after a child error, with keyboard recovery', async () => {
    let fail = true
    const tree = new FolderTree(createFolderTree(), async (query) => {
      if (query.rootId && fail) throw new Error('Folder unavailable')
      return fixture(query)
    })
    await tree.reset(scope)
    await tree.expand(ROOT)
    const rows = visibleFolderRows(tree.state)
    expect(rows[1]).toMatchObject({ type: 'error', text: 'Folder unavailable' })
    expect(moveFolderSelection(rows, 0, 1)).toBe(1)
    fail = false
    await tree.load(ROOT)
    expect(visibleFolderRows(tree.state)[1]).toMatchObject({ type: 'node', node: ALBUMS })
  })
})
