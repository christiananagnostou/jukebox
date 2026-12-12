import { invoke } from '~/services/native-command'
import { itemAt } from '~/services/page-window'
import {
  BoundedPlaylistPager,
  type PlaylistCatalogState,
  type PlaylistPage,
  type PlaylistPageQuery,
  type PlaylistSummary,
} from '~/services/playlist-client'

export type M3uImportIssueKind = 'ambiguous' | 'missing' | 'unavailable' | 'unmatched'

export interface M3uImportIssue {
  kind: M3uImportIssueKind
  line: number
  name: string
}

export interface M3uImportPreview {
  ambiguousEntries: number
  duplicateEntries: number
  matchedEntries: number
  missingEntries: number
  suggestedName: string
  token: string
  totalEntries: number
  unavailableEntries: number
  unmatchedEntries: number
}

export type M3uIssueCatalogState = PlaylistCatalogState<M3uImportIssue>

const M3U_ISSUE_PAGE_SIZE = 100

export type M3uImportDiscarder = (token: string) => Promise<boolean>

export interface M3uImportResult {
  playlist: PlaylistSummary
  skippedEntries: number
}

export interface M3uExportResult {
  exportedEntries: number
  skippedUnavailableEntries: number
}

export function pickM3uImport(): Promise<M3uImportPreview | null> {
  return invoke('pick_m3u_import')
}

export function listM3uImportIssues(token: string, query: PlaylistPageQuery): Promise<PlaylistPage<M3uImportIssue>> {
  return invoke('list_m3u_import_issues', { query, token })
}

export function applyM3uImport(token: string, name: string): Promise<M3uImportResult> {
  return invoke('apply_m3u_import', { name, token })
}

export function discardM3uImport(token: string): Promise<boolean> {
  return invoke('discard_m3u_import', { token })
}

export function previewM3uExport(playlistId: string): Promise<M3uExportResult> {
  return invoke('preview_m3u_export', { playlistId })
}

export function pickM3uExport(playlistId: string, expected?: M3uExportResult): Promise<M3uExportResult | null> {
  return invoke('pick_m3u_export', expected ? { playlistId, expected } : { playlistId })
}

export class M3uImportLease {
  private consumed = false
  private releasePromise?: Promise<boolean>

  constructor(
    private readonly token: string,
    private readonly discard: M3uImportDiscarder = discardM3uImport
  ) {}

  consume(): void {
    this.consumed = true
  }

  release(): Promise<boolean> {
    if (this.consumed) return Promise.resolve(false)
    if (!this.releasePromise) {
      this.releasePromise = this.discard(this.token)
        .then((released) => {
          this.consumed = true
          return released
        })
        .catch((error: unknown) => {
          this.releasePromise = undefined
          throw error
        })
    }
    return this.releasePromise
  }
}

export class M3uIssuePager extends BoundedPlaylistPager<M3uImportIssue, string> {
  protected override readonly serializeQueries = true
  protected override readonly errorFallback = 'Jukebox could not load the playlist import review.'

  constructor(state: M3uIssueCatalogState, fetchPage = listM3uImportIssues) {
    super(state, M3U_ISSUE_PAGE_SIZE, fetchPage)
  }

  reset(token: string): Promise<void> {
    return this.resetScope(token || undefined, token)
  }
}

export function m3uIssueAt(state: M3uIssueCatalogState, index: number): M3uImportIssue | undefined {
  return itemAt(state, index, M3U_ISSUE_PAGE_SIZE)
}
