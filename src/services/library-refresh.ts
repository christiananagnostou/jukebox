import { $, noSerialize, useSignal, useVisibleTask$, type NoSerialize } from '@builder.io/qwik'
import { listen } from '@tauri-apps/api/event'

import type { Store } from '~/App'
import { invoke } from '~/services/native-command'
import type { NativeCommand } from '~/services/native-commands'

export const LIBRARY_REFRESH_EVENT = 'library-refresh-progress'

export interface LibraryRoot {
  createdAt: string
  enabled: boolean
  id: number
  lastScanAt?: string
  path: string
  watchStatus: 'inactive' | 'starting' | 'watching' | 'degraded' | 'unavailable'
}

export interface LibraryScan {
  completedAt?: string
  discovered: number
  errorSummary?: string
  failed: number
  id: number
  rootId: number
  startedAt: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  unavailable: number
  updated: number
}

export interface LibraryReconciliation {
  changed: number
  completedAt?: string
  errorSummary?: string
  failed: number
  processed: number
  renamed: number
  rootId: number
  scanId: number
  startedAt: string
  status: 'pending' | 'preparing' | 'ready' | 'applying' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  total: number
  unavailable: number
  unchanged: number
}

export interface LibraryRefresh {
  reconciliation?: LibraryReconciliation
  scan: LibraryScan
  status: string
}

export type LibraryCommandInvoker = <T>(command: NativeCommand, args?: Record<string, unknown>) => Promise<T>

export const listLibraryRoots = (run: LibraryCommandInvoker = invoke) => run<LibraryRoot[]>('list_library_roots')

export const addLibraryRoot = (path: string, run: LibraryCommandInvoker = invoke) =>
  run<LibraryRoot>('add_library_root', { path })

export const setLibraryRootEnabled = (id: number, enabled: boolean, run: LibraryCommandInvoker = invoke) =>
  run<LibraryRoot>('set_library_root_enabled', { id, enabled })

export const listLibraryRefreshes = (run: LibraryCommandInvoker = invoke) =>
  run<LibraryRefresh[]>('list_library_refreshes')

export const startLibraryRefresh = (rootId: number, run: LibraryCommandInvoker = invoke) =>
  run<LibraryRefresh>('start_library_refresh', { rootId })

export const cancelLibraryRefresh = (scanId: number, run: LibraryCommandInvoker = invoke) =>
  run<LibraryRefresh>('cancel_library_refresh', { scanId })

export function isLibraryRefreshActive(refresh?: LibraryRefresh): boolean {
  return Boolean(refresh && !['cancelled', 'completed', 'failed', 'interrupted'].includes(refresh.status))
}

export function libraryRefreshProgress(refresh: LibraryRefresh): { processed: number; total: number } {
  if (refresh.reconciliation) {
    return { processed: refresh.reconciliation.processed, total: refresh.reconciliation.total }
  }
  return { processed: refresh.scan.discovered, total: 0 }
}

export function libraryRefreshSummary(refresh?: LibraryRefresh): string | undefined {
  if (refresh?.status !== 'completed') return undefined
  const { scan } = refresh
  const count = scan.discovered
  const result = scan.updated || scan.unavailable ? 'Library updated.' : 'Library is up to date.'
  return `Checked ${count.toLocaleString()} audio ${count === 1 ? 'file' : 'files'}. ${result}`
}

export function watcherStatusLabel(status: LibraryRoot['watchStatus']): string {
  const labels: Record<LibraryRoot['watchStatus'], string> = {
    degraded: 'Recovering',
    inactive: 'Not watching',
    starting: 'Starting',
    unavailable: 'Folder unavailable',
    watching: 'Watching for changes',
  }
  return labels[status]
}

function refreshMessage(status: string): string {
  const messages: Record<string, string> = {
    applying: 'Updating library',
    pending: 'Waiting to scan',
    preparing: 'Reading metadata',
    ready: 'Preparing catalog update',
    running: 'Scanning music folders',
  }
  return messages[status] || 'Refreshing library'
}

function refreshPhase(refresh: LibraryRefresh): number {
  if (refresh.reconciliation?.status === 'pending') return 2
  return ['pending', 'running', 'preparing', 'ready', 'applying'].indexOf(refresh.status)
}

export function recordLibraryRefresh(latest: Record<string, LibraryRefresh>, refresh: LibraryRefresh): boolean {
  const root = String(refresh.scan.rootId)
  const previous = latest[root]
  if (previous) {
    if (refresh.scan.id < previous.scan.id) return false
    if (refresh.scan.id === previous.scan.id) {
      if (!isLibraryRefreshActive(previous)) return false
      if (isLibraryRefreshActive(refresh)) {
        const phaseChange = refreshPhase(refresh) - refreshPhase(previous)
        if (
          phaseChange < 0 ||
          (phaseChange === 0 && libraryRefreshProgress(refresh).processed <= libraryRefreshProgress(previous).processed)
        ) {
          return false
        }
      }
    }
  }
  latest[root] = refresh
  return true
}

export function createLibraryRefreshProjection(store: Store) {
  const latest: Record<string, LibraryRefresh> = {}
  const completedByRoot = new Map<number, number>()
  return (refresh: LibraryRefresh, live = true): boolean => {
    const { id, rootId } = refresh.scan
    const invalidated = live && refresh.status === 'completed' && id > (completedByRoot.get(rootId) ?? 0)
    if (invalidated) {
      completedByRoot.set(rootId, id)
      store.libraryCatalog.refreshKey += 1
    }

    const previous = latest[String(rootId)]
    if (!recordLibraryRefresh(latest, refresh)) return invalidated
    const errors = store.libraryCatalog.folderErrors
    if (refresh.status === 'failed' || refresh.status === 'interrupted') {
      errors[rootId] =
        refresh.reconciliation?.errorSummary || refresh.scan.errorSummary || 'The folder scan could not finish.'
    } else {
      delete errors[rootId]
    }
    if (!live && !previous && !isLibraryRefreshActive(refresh)) return invalidated

    if (!isLibraryRefreshActive(refresh)) {
      store.sync.lastRunAt = refresh.reconciliation?.completedAt || refresh.scan.completedAt || new Date().toISOString()
    }
    const active = Object.values(latest)
      .filter(isLibraryRefreshActive)
      .reduce<LibraryRefresh | undefined>(
        (selected, item) => (!selected || refreshPhase(item) > refreshPhase(selected) ? item : selected),
        undefined
      )
    if (active) {
      const { processed, total } = libraryRefreshProgress(active)
      Object.assign(store.sync, { status: 'scanning', message: refreshMessage(active.status), processed, total })
    } else {
      Object.assign(store.sync, { status: 'idle', message: '', processed: 0, total: 0 })
    }
    return invalidated
  }
}

export function useLibraryRefreshEvents(store: Store) {
  const projection = useSignal<NoSerialize<ReturnType<typeof createLibraryRefreshProjection>>>()
  useVisibleTask$(
    ({ cleanup }) => {
      const applyRefresh = createLibraryRefreshProjection(store)
      projection.value = noSerialize(applyRefresh)
      let disposed = false
      let unlisten: (() => void) | undefined

      const hydrate = () =>
        listLibraryRefreshes()
          .then(async (refreshes) => {
            const hasFailures = refreshes.some(({ status }) => status === 'failed' || status === 'interrupted')
            const roots = hasFailures ? await listLibraryRoots() : undefined
            if (disposed) return
            for (const refresh of refreshes) {
              if (roots && !roots.some((root) => root.id === refresh.scan.rootId && root.enabled)) continue
              applyRefresh(refresh, false)
            }
          })
          .catch(() => undefined)

      void listen<LibraryRefresh>(LIBRARY_REFRESH_EVENT, ({ payload }) => {
        if (!disposed) applyRefresh(payload)
      })
        .then((stop) => {
          if (disposed) {
            stop()
            return
          }
          unlisten = stop
          void hydrate()
        })
        .catch(() => void hydrate())

      cleanup(() => {
        disposed = true
        unlisten?.()
      })
    },
    { strategy: 'document-ready' }
  )
  return $(async (rootId: number) => {
    const refresh = await startLibraryRefresh(rootId)
    projection.value?.(refresh)
    return refresh
  })
}
