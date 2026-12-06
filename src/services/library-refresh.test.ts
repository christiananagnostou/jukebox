import { describe, expect, it } from 'vitest'

import type { Store } from '~/App'

import {
  addLibraryRoot,
  createLibraryRefreshProjection,
  recordLibraryRefresh,
  cancelLibraryRefresh,
  isLibraryRefreshActive,
  libraryRefreshProgress,
  libraryRefreshSummary,
  listLibraryRefreshes,
  listLibraryRoots,
  setLibraryRootEnabled,
  startLibraryRefresh,
  watcherStatusLabel,
  type LibraryCommandInvoker,
  type LibraryRefresh,
} from './library-refresh'

const refresh = (status: string, withPreparation = false): LibraryRefresh => ({
  scan: {
    discovered: 12,
    failed: 0,
    id: 9,
    rootId: 3,
    startedAt: 'now',
    status: status === 'running' ? 'running' : 'completed',
    unavailable: 0,
    updated: 0,
  },
  reconciliation: withPreparation
    ? {
        changed: 2,
        failed: 0,
        processed: 7,
        renamed: 0,
        rootId: 3,
        scanId: 9,
        startedAt: 'now',
        status: 'preparing',
        total: 10,
        unavailable: 0,
        unchanged: 5,
      }
    : undefined,
  status,
})

describe('native library commands', () => {
  it('uses stable Tauri command names and camel-case payloads', async () => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = []
    const run: LibraryCommandInvoker = async <T>(command: string, args?: Record<string, unknown>) => {
      calls.push([command, args])
      return {} as T
    }

    await listLibraryRoots(run)
    await addLibraryRoot('/music', run)
    await setLibraryRootEnabled(3, false, run)
    await listLibraryRefreshes(run)
    await startLibraryRefresh(3, run)
    await cancelLibraryRefresh(9, run)

    expect(calls).toEqual([
      ['list_library_roots', undefined],
      ['add_library_root', { path: '/music' }],
      ['set_library_root_enabled', { id: 3, enabled: false }],
      ['list_library_refreshes', undefined],
      ['start_library_refresh', { rootId: 3 }],
      ['cancel_library_refresh', { scanId: 9 }],
    ])
  })
})

describe('library refresh presentation', () => {
  it('distinguishes active and terminal states', () => {
    expect(isLibraryRefreshActive(refresh('running'))).toBe(true)
    expect(isLibraryRefreshActive(refresh('preparing', true))).toBe(true)
    expect(isLibraryRefreshActive(refresh('completed'))).toBe(false)
    expect(isLibraryRefreshActive(refresh('failed'))).toBe(false)
  })

  it('invalidates catalog state once for a completed refresh', () => {
    const store = {
      libraryCatalog: { folderErrors: {}, refreshKey: 4 },
      sync: { lastRunAt: '', message: '', processed: 0, status: 'scanning', total: 1 },
    } as unknown as Store
    const apply = createLibraryRefreshProjection(store)
    const completed = refresh('completed')

    expect(apply(completed)).toBe(true)
    expect(store.libraryCatalog.refreshKey).toBe(5)
    expect(store.sync.status).toBe('idle')

    expect(apply(completed)).toBe(false)
    expect(store.libraryCatalog.refreshKey).toBe(5)
  })

  it('reports active progress without invalidating the catalog', () => {
    const store = {
      libraryCatalog: { folderErrors: {}, refreshKey: 2 },
      sync: { lastRunAt: '', message: '', processed: 0, status: 'idle', total: 0 },
    } as unknown as Store

    expect(createLibraryRefreshProjection(store)(refresh('preparing', true))).toBe(false)
    expect(store.sync).toMatchObject({ message: 'Reading metadata', processed: 7, status: 'scanning', total: 10 })
    expect(store.libraryCatalog.refreshKey).toBe(2)
  })

  it('keeps terminal ownership regardless of start, hydrate, and progress reply order', () => {
    const permutations = <T>(items: T[]): T[][] =>
      items.length
        ? items.flatMap((item, index) =>
            permutations(items.filter((_, i) => i !== index)).map((tail) => [item, ...tail])
          )
        : [[]]

    for (const status of ['completed', 'cancelled', 'failed']) {
      const terminal = refresh(status)
      const earlier = { ...refresh('failed'), scan: { ...terminal.scan, id: terminal.scan.id - 1 } }
      for (const order of permutations([
        { update: refresh('pending'), live: false },
        { update: refresh('running'), live: true },
        { update: terminal, live: true },
        { update: earlier, live: true },
      ])) {
        const latest: Record<string, LibraryRefresh> = {}
        const store = {
          libraryCatalog: { folderErrors: {}, refreshKey: 0 },
          sync: { lastRunAt: '', message: '', processed: 0, status: 'idle', total: 0 },
        } as unknown as Store
        const apply = createLibraryRefreshProjection(store)
        for (const { update, live } of order) {
          recordLibraryRefresh(latest, update)
          apply(update, live)
        }
        expect(latest['3']).toBe(terminal)
        expect(store.libraryCatalog.refreshKey).toBe(status === 'completed' ? 1 : 0)
        expect(store.sync.status).toBe('idle')
        expect(Boolean(store.libraryCatalog.folderErrors[3])).toBe(status === 'failed')
        expect(apply(terminal)).toBe(false)
      }
    }
  })

  it('keeps reporting another active root and invalidates a late, completed hydration event once', () => {
    const store = {
      libraryCatalog: { folderErrors: {}, refreshKey: 0 },
      sync: { lastRunAt: '', message: '', processed: 0, status: 'idle', total: 0 },
    } as unknown as Store
    const apply = createLibraryRefreshProjection(store)
    const other = refresh('running')
    other.scan = { ...other.scan, id: 10, rootId: 4 }
    apply(other)
    const completed = refresh('completed')
    apply(completed, false)
    expect(apply(completed)).toBe(true)
    expect(apply(completed)).toBe(false)
    expect(store.sync.status).toBe('scanning')
    apply({ ...other, status: 'completed' })
    expect(store.sync.status).toBe('idle')
    expect(store.libraryCatalog.refreshKey).toBe(2)
  })

  it('restores a stalled folder and keeps its recovery action until that folder retries', () => {
    const store = {
      libraryCatalog: { folderErrors: {}, refreshKey: 0 },
      sync: { status: 'idle', message: '' },
    } as unknown as Store
    const apply = createLibraryRefreshProjection(store)
    const failed = refresh('failed')
    failed.scan.errorSummary = 'Timed out waiting for the music folder.'
    const other = { ...refresh('completed'), scan: { ...failed.scan, id: 20, rootId: 8 } }
    apply(failed, false)
    apply(other)
    expect(store.libraryCatalog.folderErrors).toEqual({ 3: failed.scan.errorSummary })
    expect(store.libraryCatalog.refreshKey).toBe(1)
    apply({ ...refresh('pending'), scan: { ...failed.scan, id: 10 } })
    apply(failed)
    expect(store.libraryCatalog.folderErrors).toEqual({})
    expect(store.sync.status).toBe('scanning')
    apply({ ...refresh('completed'), scan: { ...failed.scan, id: 10 } })
    expect(store.sync.status).toBe('idle')
  })

  it('uses preparation progress when it exists', () => {
    expect(libraryRefreshProgress(refresh('running'))).toEqual({ processed: 12, total: 0 })
    expect(libraryRefreshProgress(refresh('preparing', true))).toEqual({ processed: 7, total: 10 })
  })

  it('reports what the last successful refresh did', () => {
    expect(libraryRefreshSummary(refresh('failed'))).toBeUndefined()
    const finished = refresh('completed')
    expect(libraryRefreshSummary(finished)).toBe('Checked 12 audio files. Library is up to date.')
    expect(libraryRefreshSummary({ ...finished, scan: { ...finished.scan, discovered: 1, updated: 1 } })).toBe(
      'Checked 1 audio file. Library updated.'
    )
  })

  it('maps watcher states to concise labels', () => {
    expect(watcherStatusLabel('watching')).toBe('Watching for changes')
    expect(watcherStatusLabel('degraded')).toBe('Recovering')
    expect(watcherStatusLabel('unavailable')).toBe('Folder unavailable')
  })
})
