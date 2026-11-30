import type { StorageNode } from '~/App'
import { queryStorage, type StoragePageFetcher, type StorageQuery } from './library-client'
import { getErrorMessage } from '~/utils/Errors'

const ROOT = 'roots'
const PAGE_SIZE = 100
type FolderScope = Pick<StorageQuery, 'direction' | 'q'>

interface Branch {
  items: StorageNode[]
  total: number | null
  loading: boolean
  error: string
}

export const createFolderTree = () => ({
  branches: {} as Record<string, Branch>,
  expanded: {} as Record<string, true>,
  revision: null as number | null,
})

export type FolderTreeState = ReturnType<typeof createFolderTree>

export const folderKey = (node: StorageNode | null) =>
  node ? JSON.stringify([node.rootId, node.kind, node.relativePath, node.songId]) : ROOT

export type FolderRow = {
  key: string
  parent: StorageNode | null
  depth: number
} & (
  | { type: 'node'; node: StorageNode; index: number; count: number }
  | { type: 'more' | 'loading' | 'error' | 'empty'; text: string }
)

export function visibleFolderRows(state: FolderTreeState): FolderRow[] {
  const rows: FolderRow[] = []
  function append(parent: StorageNode | null, depth: number) {
    const key = folderKey(parent)
    const branch = state.branches[key]
    const items = branch?.items ?? []
    const count = branch?.total ?? 0
    for (const [index, node] of items.entries()) {
      const nodeKey = folderKey(node)
      rows.push({ type: 'node', key: nodeKey, node, parent, depth, index, count })
      if (state.expanded[nodeKey]) append(node, depth + 1)
    }
    let tail: { type: 'more' | 'loading' | 'error' | 'empty'; text: string } | undefined
    if (branch?.error) tail = { type: 'error', text: branch.error }
    else if (branch?.loading || (!branch && !parent)) tail = { type: 'loading', text: 'Loading folders…' }
    else if (!branch || items.length < count) tail = { type: 'more', text: 'Show more' }
    else if (!count && parent) tail = { type: 'empty', text: 'No indexed music here.' }
    if (tail) rows.push({ ...tail, key: `tail:${key}`, parent, depth })
  }
  append(null, 1)
  return rows
}

export const isFolderRowSelectable = (row: FolderRow | undefined) =>
  row?.type === 'node' || row?.type === 'more' || row?.type === 'error'

export function moveFolderSelection(rows: FolderRow[], current: number, step: -1 | 1): number {
  for (let distance = 1; distance <= rows.length; distance += 1) {
    const index = (current + step * distance + rows.length) % rows.length
    if (isFolderRowSelectable(rows[index])) return index
  }
  return -1
}

export class FolderTree {
  private generation = 0
  private scope?: FolderScope

  constructor(
    readonly state: FolderTreeState,
    private readonly fetchPage: StoragePageFetcher = queryStorage
  ) {}

  reset(scope: FolderScope, force = false): Promise<void> {
    const sameScope = scope.direction === this.scope?.direction && scope.q === this.scope.q
    if (sameScope && !force) return Promise.resolve()
    this.generation += 1
    this.scope = scope
    this.state.branches = {}
    this.state.revision = null
    if (!sameScope) this.state.expanded = {}
    return this.load(null)
  }

  expand(node: StorageNode): Promise<void> {
    if (node.kind === 'track') return Promise.resolve()
    const key = folderKey(node)
    this.state.expanded[key] = true
    return this.state.branches[key] ? Promise.resolve() : this.load(node)
  }

  collapse(node: StorageNode): void {
    delete this.state.expanded[folderKey(node)]
  }

  collapseAll(): void {
    this.state.expanded = {}
  }

  async load(parent: StorageNode | null): Promise<void> {
    const scope = this.scope
    if (!scope || parent?.kind === 'track') return
    const generation = this.generation
    const key = folderKey(parent)
    if (!this.state.branches[key]) this.state.branches[key] = { items: [], loading: false, error: '', total: null }
    const branch = this.state.branches[key]
    if (branch.loading || (branch.total !== null && branch.total <= branch.items.length)) return
    const offset = branch.items.length
    branch.loading = true
    branch.error = ''
    try {
      const page = await this.fetchPage({
        ...scope,
        rootId: parent?.rootId,
        parent: parent?.relativePath ?? '',
        offset,
        limit: PAGE_SIZE,
      })
      if (generation !== this.generation) return
      if (this.state.revision !== null && page.revision !== this.state.revision) {
        await this.reset(scope, true)
        return
      }
      this.state.revision = page.revision
      if (!page.items.length && offset < page.total) throw new Error('Some folder entries could not be loaded.')
      branch.items = [...branch.items, ...page.items]
      branch.total = page.total
    } catch (error) {
      if (generation === this.generation) branch.error = getErrorMessage(error) || 'Could not load this folder.'
    } finally {
      if (generation === this.generation) branch.loading = false
    }
  }

  dispose(): void {
    this.generation += 1
    this.scope = undefined
  }
}
