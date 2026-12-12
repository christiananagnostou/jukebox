import type { StorageNode } from '~/App'
import { getErrorMessage } from '~/utils/Errors'

import { queryStorage, type StoragePageFetcher, type StorageQuery } from './library-client'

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
  collapsed: {} as Record<string, true>,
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
  const branchFrame = (parent: StorageNode | null, key: string) => ({
    parent,
    key,
    branch: state.branches[key],
    next: 0,
  })
  const stack = [branchFrame(null, ROOT)]
  const ancestors = new Set<string>()
  while (stack.length) {
    const frame = stack[stack.length - 1]
    const { parent, key, branch } = frame
    const depth = stack.length
    const items = branch?.items ?? []
    const count = branch?.total ?? 0
    if (frame.next < items.length) {
      const index = frame.next++
      const node = items[index]
      const nodeKey = folderKey(node)
      if (ancestors.has(nodeKey)) continue
      rows.push({ type: 'node', key: nodeKey, node, parent, depth, index, count })
      if (state.expanded[nodeKey]) {
        ancestors.add(nodeKey)
        stack.push(branchFrame(node, nodeKey))
      }
      continue
    }
    stack.pop()
    ancestors.delete(key)
    let tail: { type: 'more' | 'loading' | 'error' | 'empty'; text: string } | undefined
    if (branch?.error) tail = { type: 'error', text: branch.error }
    else if (branch?.loading || (!branch && !parent)) tail = { type: 'loading', text: 'Loading folders…' }
    else if (!branch || items.length < count) tail = { type: 'more', text: 'Show more' }
    else if (!count && parent) tail = { type: 'empty', text: 'No indexed music here.' }
    if (tail) rows.push({ ...tail, key: `tail:${key}`, parent, depth })
  }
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
  private collapseGeneration = 0
  private scope?: FolderScope
  private browseTree?: { direction: FolderScope['direction']; state: FolderTreeState }

  constructor(
    readonly state: FolderTreeState,
    private readonly fetchPage: StoragePageFetcher = queryStorage,
    private readonly rememberCollapses?: () => void
  ) {}

  async reset(scope: FolderScope, force = false): Promise<void> {
    const sameScope = scope.direction === this.scope?.direction && scope.q === this.scope.q
    if (sameScope && !force) return
    if (scope.q && !this.scope?.q) {
      this.browseTree = { direction: this.scope?.direction ?? scope.direction, state: { ...this.state } }
      this.state.collapsed = {}
    } else if (!scope.q && this.browseTree) {
      const previous = this.browseTree
      this.browseTree = undefined
      this.state.collapsed = previous.state.collapsed
      if (
        !force &&
        scope.direction === previous.direction &&
        this.state.revision !== null &&
        this.state.revision === previous.state.revision &&
        !Object.values(previous.state.branches).some((branch) => branch.loading || branch.error)
      ) {
        this.generation++
        this.scope = scope
        Object.assign(this.state, previous.state)
        return
      }
    }
    this.resetBranches(scope, sameScope)
    const generation = this.generation
    const collapseGeneration = this.collapseGeneration
    await this.load(null)

    const visited = new Set<string>()
    let branch = this.state.branches[ROOT]
    while (
      generation === this.generation &&
      collapseGeneration === this.collapseGeneration &&
      branch?.total === 1 &&
      branch.items.length === 1
    ) {
      const node = branch.items[0]
      const key = folderKey(node)
      if (node.kind === 'track' || this.state.collapsed[key] || visited.has(key)) return
      visited.add(key)
      await this.expand(node)
      branch = this.state.branches[key]
    }
  }

  private resetBranches(scope: FolderScope, keepExpanded: boolean): void {
    this.generation += 1
    this.scope = scope
    this.state.branches = {}
    this.state.revision = null
    if (!keepExpanded) this.state.expanded = {}
  }

  expand(node: StorageNode): Promise<void> {
    if (node.kind === 'track') return Promise.resolve()
    const key = folderKey(node)
    if (this.state.collapsed[key]) {
      delete this.state.collapsed[key]
      if (!this.scope?.q) this.rememberCollapses?.()
    }
    this.state.expanded[key] = true
    return this.state.branches[key] ? Promise.resolve() : this.load(node)
  }

  collapse(node: StorageNode): void {
    const key = folderKey(node)
    this.collapseGeneration += 1
    delete this.state.expanded[key]
    this.state.collapsed[key] = true
    if (!this.scope?.q) this.rememberCollapses?.()
  }

  collapseAll(): void {
    this.collapseGeneration += 1
    for (const key of Object.keys(this.state.expanded)) this.state.collapsed[key] = true
    this.state.expanded = {}
    if (!this.scope?.q) this.rememberCollapses?.()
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
        this.resetBranches(scope, true)
        await this.load(null)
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
