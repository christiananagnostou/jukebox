import { MAX_QUEUE_LENGTH, normalizeTrack } from '../../src-tauri/src/remote_access/player-core.js'
import type { CatalogCopy } from '../services/catalog-groups'
import type { LibraryDestination } from '../services/library-destination'
import { LIBRARY_SEARCH_MAX_LENGTH } from '../services/library-search'
import {
  availableMusicSources,
  MUSIC_SCOPE_STORAGE_KEY,
  parseMusicScope,
  reduceMusicSources,
  resolveMusicScope,
} from '../services/music-sources'
import type { MusicScope } from '../services/music-sources'
import { CatalogError, MobileCatalog } from './catalog'
import { destinationSourceId } from './model'
import type { BrowseLocation, CatalogRow, CatalogSource, LibraryModel, PlayerTrack, SectionRead, View } from './model'

type Frame = Pick<LibraryModel, 'view' | 'location' | 'search' | 'query'>
type Read = 'initial' | 'refresh' | 'append'

export interface MobileQueueContinuation {
  read: (signal: AbortSignal) => Promise<{ tracks: PlayerTrack[]; next?: MobileQueueContinuation }>
}

export class LibraryController {
  private catalog
  private disposed = false
  private reads = new Map<string, AbortController>()
  private discovery?: AbortController
  private history: Frame[] = []
  private indexes = new Map<string, Map<string, number>>()

  constructor(
    readonly state: LibraryModel,
    fetcher: typeof fetch = (...args) => fetch(...args),
    private onJellyfinAccessLost: () => void = () => {},
    private storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  ) {
    this.catalog = new MobileCatalog(fetcher)
  }

  initialize() {
    let saved: string | null = null
    try {
      saved = this.storage?.getItem(MUSIC_SCOPE_STORAGE_KEY) ?? null
    } catch {
      // Browsing still works in the current session.
    }
    const s = this.state
    s.sources = reduceMusicSources(s.sources, { type: 'restorePreference', scope: parseMusicScope(saved) })
    return Promise.all([this.restart(), this.discover()])
  }

  dispose() {
    this.disposed = true
    this.cancelReads()
    this.discovery?.abort()
    this.catalog.clear()
  }

  async discover() {
    if (this.discovery || this.disposed) return
    const work = new AbortController()
    this.discovery = work
    const s = this.state
    const generation = s.sources.jellyfin.generation + 1
    this.catalog.clearRemote()
    s.sources = reduceMusicSources(s.sources, { type: 'checkJellyfin', generation })
    try {
      const libraries = await this.catalog.libraries(work.signal)
      if (work.signal.aborted) return
      s.sources = reduceMusicSources(s.sources, {
        type: 'finishJellyfin',
        generation,
        result: { state: 'ready', libraries },
      })
    } catch (error) {
      if (work.signal.aborted) return
      if (error instanceof CatalogError && error.kind === 'disconnected') this.disconnectJellyfin(generation)
      else
        s.sources = reduceMusicSources(s.sources, {
          type: 'finishJellyfin',
          generation,
          result: { state: 'unavailable', message: 'Could not connect to Jellyfin.' },
        })
    } finally {
      if (this.discovery === work) this.discovery = undefined
    }
    if (!work.signal.aborted) await this.reconcile()
  }

  offline() {
    this.catalog.clear()
    this.discovery?.abort()
    this.discovery = undefined
    const s = this.state
    const generation = s.sources.jellyfin.generation + 1
    s.sources = reduceMusicSources(reduceMusicSources(s.sources, { type: 'checkJellyfin', generation }), {
      type: 'finishJellyfin',
      generation,
      result: { state: 'unavailable', message: 'Jellyfin needs an internet connection.' },
    })
    void this.restart(true)
  }

  selectScope(scope: MusicScope) {
    const s = this.state
    s.sources = reduceMusicSources(s.sources, { type: 'selectScope', scope })
    try {
      this.storage?.setItem(MUSIC_SCOPE_STORAGE_KEY, JSON.stringify(scope))
    } catch {
      // The in-memory preference remains usable.
    }
    if (s.location.kind === 'catalog' || (s.location.kind === 'collection' && 'group' in s.location.destination))
      return this.restart()
  }

  navigate(view: View) {
    const s = this.state
    if (s.location.kind !== 'catalog' && this.history[0]) {
      s.search = this.history[0].search
      s.query = this.history[0].query
    }
    this.history = []
    s.view = view
    s.location = { kind: 'catalog' }
    return this.restart()
  }

  openSource(sourceId: string) {
    return this.open({ kind: 'source', sourceId }, this.state.view)
  }

  openCollection(destination: LibraryDestination, label: string) {
    return this.open({ kind: 'collection', destination, label }, destination.kind === 'album' ? 'tracks' : 'albums')
  }

  switchArtistView(view: 'albums' | 'tracks') {
    const s = this.state
    if (s.location.kind !== 'collection' || s.location.destination.kind !== 'artist' || s.view === view) return
    s.view = view
    return this.restart()
  }

  private open(location: BrowseLocation, view: View) {
    const s = this.state
    this.history.push({ location: s.location, view: s.view, search: s.search, query: s.query })
    if (this.history.length > 8) this.history.splice(1, 1)
    if (location.kind === 'collection') {
      s.search = ''
      s.query = ''
    }
    s.view = view
    s.location = location
    return this.restart()
  }

  back() {
    const previous = this.history.pop()
    if (!previous) return
    Object.assign(this.state, previous)
    return this.restart()
  }

  search(value = this.state.search) {
    this.state.search = value
    const query = [...value.trim()].slice(0, LIBRARY_SEARCH_MAX_LENGTH).join('')
    if (query === this.state.query) return
    this.state.query = query
    return this.restart(true)
  }

  refresh() {
    this.catalog.clear()
    return Promise.all([this.restart(true), this.discover()])
  }

  nextPage(id: string) {
    const section = this.state.sections.find(({ source }) => source.id === id)
    if (section?.read.state === 'ready' && section.read.page.next) return this.read(section.source, 'append')
  }

  retry(id: string) {
    const section = this.state.sections.find(({ source }) => source.id === id)
    if (section?.read.state === 'ready' && section.read.page.indexing) return this.read(section.source, 'refresh')
    if (section?.read.state !== 'error') return
    this.invalidate(section.source)
    return this.read(section.source, section.read.retry)
  }

  playbackSelection(generation: number, sourceId: string, id: string, explicitCopyId?: string) {
    if (generation !== this.state.generation || this.state.view !== 'tracks') return
    const section = this.state.sections.find(({ source }) => source.id === sourceId)
    const index = this.indexes.get(sourceId)?.get(id)
    if (!section || index === undefined || !('page' in section.read) || !section.read.page) return
    const { rows, revision, total, grouped } = section.read.page
    const row = rows[index]
    if (row?.kind !== 'tracks' || row.key !== id) return
    const start = Math.max(0, index - 25)
    const end = Math.min(rows.length, start + MAX_QUEUE_LENGTH)
    const tracks = rows.slice(start, end).flatMap((row) => (row.kind === 'tracks' ? [row.track] : []))
    if (explicitCopyId && explicitCopyId !== row.track.id) {
      const copy = row.copies?.find((copy: CatalogCopy) => copy.id === explicitCopyId)
      if (!copy) return
      tracks[index - start] = normalizeTrack({
        ...row.track,
        id: copy.id,
        remoteState: copy.sourceId === 'local' ? undefined : 'authorized',
        jellyfinAlbumId: undefined,
        jellyfinArtists: undefined,
      })
    }
    const source = section.source
    const query = { location: this.state.location, view: this.state.view, search: this.state.query }
    const continuation = (cursor: string): MobileQueueContinuation => ({
      read: async (signal) => {
        if (source.kind !== 'grouped') throw new Error('Playback order changed.')
        const page = await this.catalog.groupedPage(source, query, cursor, signal)
        if (page.revision !== revision || page.total !== total)
          throw new CatalogError('changed', 'The library changed.')
        return {
          tracks: page.rows.flatMap((row) => (row.kind === 'tracks' ? [row.track] : [])),
          next: page.next ? continuation(page.next) : undefined,
        }
      },
    })
    return {
      tracks,
      index: index - start,
      continuation:
        source.kind === 'grouped' &&
        grouped &&
        total !== undefined &&
        end < total &&
        section.read.state !== 'refreshing'
          ? continuation(String(end))
          : undefined,
    }
  }

  private targetSources(): CatalogSource[] {
    const { location, sources } = this.state
    if (location.kind === 'catalog' || (location.kind === 'collection' && 'group' in location.destination)) {
      const selected = resolveMusicScope(sources).sources
      return selected.length ? [{ kind: 'grouped', id: 'grouped', label: 'Library', sources: selected }] : []
    }
    const id = location.kind === 'source' ? location.sourceId : destinationSourceId(location.destination)
    return availableMusicSources(sources).filter((source) => source.id === id)
  }

  private restart(preserve = false) {
    this.cancelReads()
    const s = this.state
    ++s.generation
    if (!preserve) {
      s.sections = []
      this.indexes.clear()
      return this.reconcile()
    }
    return this.reconcile('refresh')
  }

  private reconcile(mode: 'initial' | 'refresh' = 'initial') {
    const expected = this.targetSources()
    const targetIds = new Set(expected.map(({ id }) => id))
    const previous = new Map(this.state.sections.map((section) => [section.source.id, section]))
    const scopeKey = (source: CatalogSource | undefined) =>
      source?.kind === 'grouped' ? source.sources.map(({ id }) => id).join(',') : source?.id
    this.cancelReads(targetIds)
    for (const id of this.indexes.keys()) if (!targetIds.has(id)) this.indexes.delete(id)
    const changed = new Set(
      expected.filter((source) => scopeKey(source) !== scopeKey(previous.get(source.id)?.source)).map(({ id }) => id)
    )
    this.state.sections = expected.map((source) => {
      const old = previous.get(source.id)
      const kept =
        source.kind === 'grouped' &&
        old?.source.kind === 'grouped' &&
        old.source.sources.every(({ id }) => source.sources.some((candidate) => candidate.id === id))
      const read = old && (!changed.has(source.id) || kept) ? old.read : { state: 'loading' as const }
      return { source, read }
    })
    const pending = expected.filter((source) => mode === 'refresh' || changed.has(source.id))
    return Promise.all(pending.map((source) => this.read(source, mode)))
  }

  private cancelReads(keep?: Set<string>) {
    for (const [id, request] of this.reads) {
      if (keep?.has(id)) continue
      request.abort()
      this.reads.delete(id)
    }
  }

  private disconnectJellyfin(generation = this.state.sources.jellyfin.generation + 1) {
    const s = this.state
    if (s.sources.jellyfin.generation !== generation) {
      this.discovery?.abort()
      this.discovery = undefined
      s.sources = reduceMusicSources(s.sources, { type: 'checkJellyfin', generation })
    }
    s.sources = reduceMusicSources(s.sources, { type: 'finishJellyfin', generation, result: { state: 'disconnected' } })
    this.catalog.clearRemote()
    this.onJellyfinAccessLost()
  }

  private setRead(id: string, read: SectionRead) {
    const section = this.state.sections.find(({ source }) => source.id === id)
    if (section) section.read = read
  }

  private invalidate(source: CatalogSource) {
    if (source.kind === 'grouped') this.catalog.clear()
    else this.catalog.invalidate(source)
  }

  private async read(source: CatalogSource, mode: Read): Promise<void> {
    const s = this.state
    const id = source.id
    const section = s.sections.find(({ source }) => source.id === id)
    if (!section || this.disposed) return
    const request = new AbortController()
    this.reads.get(id)?.abort()
    this.reads.set(id, request)
    const previous = 'page' in section.read ? section.read.page : undefined
    const current = () => this.reads.get(id) === request
    const next = mode === 'append' ? (previous?.next ?? null) : null
    this.setRead(
      id,
      previous ? { state: mode === 'append' ? 'paging' : 'refreshing', page: previous } : { state: 'loading' }
    )
    try {
      const query = { location: s.location, view: s.view, search: s.query }
      const page =
        source.kind === 'grouped'
          ? await this.catalog.groupedPage(source, query, next, request.signal)
          : await this.catalog.page(source, query, next, request.signal)
      if (!current()) return
      const indexes = next ? this.indexes.get(id) : undefined
      const overlaps = page.rows.some(({ key }) => indexes?.has(key))
      if (next && previous && (overlaps || previous.revision !== page.revision || previous.total !== page.total)) {
        this.invalidate(source)
        return this.read(source, 'refresh')
      }
      const seen = indexes ?? new Map<string, number>()
      const start = next && previous ? previous.rows.length : 0
      const rows: CatalogRow[] = []
      for (const row of page.rows) {
        if (seen.has(row.key)) continue
        seen.set(row.key, start + rows.length)
        rows.push(row)
      }
      if (next && previous) previous.rows.push(...rows)
      this.indexes.set(id, seen)
      this.setRead(id, { state: 'ready', page: { ...page, rows: next && previous ? previous.rows : rows } })
    } catch (error) {
      if (!current()) return
      if (error instanceof CatalogError && error.kind === 'disconnected') {
        this.disconnectJellyfin()
        await this.reconcile()
        return
      }
      if (error instanceof CatalogError && error.kind === 'changed' && mode === 'append') {
        this.invalidate(source)
        return this.read(source, 'refresh')
      }
      const denied = error instanceof CatalogError && error.kind === 'denied'
      this.setRead(id, {
        state: 'error',
        message: error instanceof CatalogError ? error.message : 'Could not load the library.',
        retry: denied || mode !== 'append' ? 'refresh' : 'append',
        page: denied || previous?.indexing ? undefined : previous,
      })
      if (denied) {
        this.indexes.delete(id)
        this.invalidate(source)
      }
    } finally {
      if (current()) this.reads.delete(id)
    }
  }
}
