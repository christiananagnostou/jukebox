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
  it('renders deep expanded chains without using the call stack and unwinds pending page rows', () => {
    const state = createFolderTree()
    let key = folderKey(null)
    const depth = 20_000
    for (let i = 0; i < depth; i++) {
      const node = { ...ALBUMS, relativePath: String(i) }
      state.branches[key] = { items: [node], total: i ? 1 : 2, loading: false, error: '' }
      key = folderKey(node)
      state.expanded[key] = true
    }
    state.branches[key] = { items: [], total: 0, loading: false, error: '' }

    const rows = visibleFolderRows(state)
    expect(rows).toHaveLength(depth + 2)
    expect(rows[depth]).toMatchObject({ type: 'empty', depth: depth + 1 })
    expect(rows.at(-1)).toMatchObject({ type: 'more', parent: null, depth: 1 })
    expect(moveFolderSelection(rows, depth - 1, 1)).toBe(depth + 1)
  })

  it('skips cycles by folder identity on the current path only, preserving sibling indices', () => {
    const state = createFolderTree()
    const other = { ...ROOT, rootId: 5 }
    const track: StorageNode = { ...ALBUMS, kind: 'track', songId: 'track' }
    const expand = (parent: StorageNode | null, ...items: StorageNode[]) => {
      const key = folderKey(parent)
      if (parent) state.expanded[key] = true
      state.branches[key] = { items, total: items.length, loading: false, error: '' }
    }
    expand(null, ROOT, other)
    expand(ROOT, { ...ROOT }, ALBUMS)
    expand(other, ALBUMS)
    expand(ALBUMS, { ...ROOT }, track)

    const rows = visibleFolderRows(state)
    expect(rows.map((row) => row.type === 'node' && [row.node, row.depth, row.index])).toEqual([
      [ROOT, 1, 0],
      [ALBUMS, 2, 1],
      [track, 3, 1],
      [other, 1, 1],
      [ALBUMS, 2, 0],
      [ROOT, 3, 0],
      [track, 3, 1],
    ])
  })

  it('opens in place, pages only the requested branch, and reopens cached branches', async () => {
    const fetch = vi.fn(async (query: StorageQuery) => fixture(query))
    const tree = new FolderTree(createFolderTree(), fetch)
    await tree.reset(scope)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(Object.keys(tree.state.expanded)).toEqual([folderKey(ROOT), folderKey(ALBUMS)])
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
    await tree.load(ALBUMS)
    release()
    await oldSearch
    expect(tree.state.revision).toBe(2)
    expect(visibleFolderRows(tree.state).map(({ type }) => type)).toEqual(['node', 'more'])
    expect(tree.state.expanded[folderKey(ROOT)]).toBe(true)
  })

  it('restores the unfiltered tree and keeps search-only collapses out of the saved folder choices', async () => {
    let revision = 1
    const fetch = vi.fn(async (query: StorageQuery) => fixture(query, revision))
    const remember = vi.fn()
    const tree = new FolderTree(createFolderTree(), fetch, remember)
    await tree.reset(scope)
    tree.collapse(ROOT)
    await tree.reset({ ...scope, q: 'artist' })
    expect(tree.state.expanded[folderKey(ROOT)]).toBe(true)
    tree.collapse(ALBUMS)
    const beforeClear = fetch.mock.calls.length
    await tree.reset(scope)
    expect(tree.state.collapsed).toEqual({ [folderKey(ROOT)]: true })
    expect(visibleFolderRows(tree.state)).toHaveLength(1)
    expect(fetch).toHaveBeenCalledTimes(beforeClear)
    expect(remember).toHaveBeenCalledTimes(1)

    revision++
    await tree.reset({ ...scope, q: 'artist' })
    await tree.reset(scope)
    expect(tree.state.revision).toBe(2)
    expect(visibleFolderRows(tree.state)).toHaveLength(1)
  })

  it('keeps the parent and siblings visible after a child error, with keyboard recovery', async () => {
    let fail = true
    const tree = new FolderTree(createFolderTree(), async (query) => {
      if (query.rootId && fail) throw new Error('Folder unavailable')
      return fixture(query)
    })
    await tree.reset(scope)
    const rows = visibleFolderRows(tree.state)
    expect(rows[1]).toMatchObject({ type: 'error', text: 'Folder unavailable' })
    expect(moveFolderSelection(rows, 0, 1)).toBe(1)
    fail = false
    await tree.load(ROOT)
    expect(visibleFolderRows(tree.state)[1]).toMatchObject({ type: 'node', node: ALBUMS })
  })

  it('opens precisely the unique folder prefix across root counts, branch shapes, and manual choices', async () => {
    const nextDirectory = (parent: StorageNode, name: string): StorageNode => ({
      ...parent,
      name,
      kind: 'directory',
      relativePath: [parent.relativePath, name].filter(Boolean).join('/'),
    })
    for (let depth = 0; depth <= 6; depth += 1) {
      const chain = [ROOT]
      for (let index = 0; index < depth; index += 1) chain.push(nextDirectory(chain.at(-1)!, `Layer ${index}`))
      const last = chain.at(-1)!
      const track: StorageNode = {
        ...last,
        name: 'Track 1',
        kind: 'track',
        relativePath: `${last.relativePath}/1`,
        songId: '1',
      }
      const folder = nextDirectory(last, 'Subfolder')
      for (const roots of [[], [ROOT], [ROOT, { ...ROOT, rootId: 5 }]]) {
        for (const children of [[], [track], [folder, track], [folder, nextDirectory(last, 'Other')]]) {
          for (let collapsed = -1; collapsed < chain.length; collapsed += 1) {
            const state = createFolderTree()
            if (collapsed >= 0) state.collapsed[folderKey(chain[collapsed])] = true
            const fetch = vi.fn(async ({ rootId, parent }: StorageQuery) => {
              const index = chain.findIndex((node) => node.relativePath === parent)
              const items = rootId === undefined ? roots : index === depth ? children : [chain[index + 1]]
              return { items, total: items.length, revision: 1 }
            })
            await new FolderTree(state, fetch).reset(scope)
            const opened = roots.length === 1 ? chain.slice(0, collapsed < 0 ? chain.length : collapsed) : []
            expect(Object.keys(state.expanded)).toEqual(opened.map(folderKey))
            expect(fetch.mock.calls.map(([query]) => [query.rootId, query.parent, query.offset])).toEqual([
              [undefined, '', 0],
              ...opened.map((node) => [node.rootId, node.relativePath, 0]),
            ])
          }
        }
      }
    }
  })

  it('honors a collapse made between auto-opening a parent and receiving its children', async () => {
    let release!: () => void
    let started!: () => void
    const hold = new Promise<void>((resolve) => (release = resolve))
    const entered = new Promise<void>((resolve) => (started = resolve))
    const fetch = vi.fn(async (query: StorageQuery) => {
      if (query.rootId) {
        started()
        await hold
      }
      return fixture(query)
    })
    const remember = vi.fn()
    const tree = new FolderTree(createFolderTree(), fetch, remember)
    const opening = tree.reset(scope)
    await entered
    tree.collapse(ROOT)
    release()
    await opening
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(visibleFolderRows(tree.state)).toHaveLength(1)
    expect(remember).toHaveBeenCalledTimes(1)

    const next = new FolderTree({ ...createFolderTree(), collapsed: { ...tree.state.collapsed } }, fetch, remember)
    await next.reset(scope)
    expect(fetch).toHaveBeenCalledTimes(3)
    await next.expand(ROOT)
    expect(next.state.expanded[folderKey(ROOT)]).toBe(true)
    expect(next.state.collapsed[folderKey(ROOT)]).toBeUndefined()
  })
})
