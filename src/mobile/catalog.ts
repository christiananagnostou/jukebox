import { createLibraryClient, LIBRARY_CACHE } from '../../src-tauri/src/remote_access/data-cache.js'
import { normalizeTrack } from '../../src-tauri/src/remote_access/player-core.js'
import { parseJellyfinId } from '../jellyfin/model'
import type { JellyfinLibrary, JellyfinPage } from '../jellyfin/model'
import type { GroupCollection, GroupPage, GroupWindow } from '../services/catalog-groups'
import type { JellyfinMusicSource, MusicSource } from '../services/music-sources'
import { mobileJellyfinTrack } from './model'
import type { Album, Artist, BrowseLocation, BrowsePage, CatalogRow, CatalogSource, View } from './model'

const PAGE_SIZE = 50

export interface CatalogQuery {
  location: BrowseLocation
  view: View
  search: string
}

export class CatalogError extends Error {
  constructor(
    readonly kind: 'disconnected' | 'denied' | 'changed' | 'unavailable',
    message: string
  ) {
    super(message)
  }
}

function assertResponse(response: Response, remote = false) {
  if (response.ok) return
  if (remote && response.status === 401)
    throw new CatalogError('disconnected', 'Enable mobile sharing in desktop Library settings.')
  if (remote && [403, 404].includes(response.status))
    throw new CatalogError('denied', 'This Jellyfin library is unavailable. Check access in desktop Library settings.')
  if (response.status === 409) throw new CatalogError('changed', 'The library changed.')
  throw new CatalogError('unavailable', 'Could not load the library.')
}

function aggregateRows(view: 'albums' | 'artists', rows: (Album | Artist)[]): CatalogRow[] {
  return view === 'albums'
    ? (rows as Album[]).map((album) => ({
        kind: 'albums',
        key: JSON.stringify([album.value, album.artistValue, album.isCompilation]),
        album,
      }))
    : (rows as Artist[]).map((artist) => ({ kind: 'artists', key: artist.value, artist }))
}

function offsetPage(offset: number, rows: CatalogRow[], total: number, revision: string, offline = false): BrowsePage {
  if (!Number.isSafeInteger(total) || total < 0 || rows.length > PAGE_SIZE) throw new Error('Invalid library response.')
  const next = offset + rows.length
  return { rows, total, next: rows.length && next < total ? String(next) : null, revision, offline }
}

function localTrackPage(items: unknown[], revision: string, next: string | null, offline: boolean): BrowsePage {
  if (!Array.isArray(items) || items.length > PAGE_SIZE) throw new Error('Invalid songs response.')
  const rows = items.map((value): CatalogRow => {
    const track = normalizeTrack(value)
    if (track.remoteState) throw new Error('The local library returned an invalid track.')
    return { kind: 'tracks', key: track.id, track }
  })
  return { rows, next, revision, offline }
}

function jellyfinPage(source: JellyfinMusicSource, view: View, offset: number, page: JellyfinPage): BrowsePage {
  if (!Array.isArray(page.items)) throw new Error('Invalid Jellyfin music response.')
  const rows = page.items.map((item): CatalogRow => {
    const identity = parseJellyfinId(item.id)
    if (view !== item.kind || !identity || source.id !== `jf_${identity.key}_${identity.library}`)
      throw new Error('Jellyfin returned music from a different library.')
    switch (item.kind) {
      case 'tracks':
        return { kind: 'tracks', key: item.id, track: mobileJellyfinTrack(item) }
      case 'albums':
        return {
          kind: 'albums',
          key: item.id,
          album: {
            name: item.name,
            value: item.id,
            artist: item.artist,
            artistValue: '',
            date: String(item.year ?? ''),
            trackCount: 0,
          },
        }
      case 'artists':
        return {
          kind: 'artists',
          key: item.id,
          artist: { name: item.name, value: item.id, albumCount: 0, trackCount: 0 },
        }
    }
  })
  return { ...offsetPage(offset, rows, page.total, String(page.revision ?? source.id)), indexing: page.indexing }
}

export class MobileCatalog {
  private local
  private remote = new Map<string, { sourceId: string; expires: number; page: BrowsePage }>()
  private groups = new Map<string, { expires: number; page: BrowsePage }>()
  private offlineWarmup = new Set<string>()
  private remoteGeneration = 0

  constructor(private fetcher: typeof fetch) {
    this.local = createLibraryClient(fetcher)
  }

  clear() {
    this.local.clear()
    this.clearRemote()
  }

  clearRemote(sourceId?: string) {
    ++this.remoteGeneration
    this.groups.clear()
    if (!sourceId) this.remote.clear()
    else for (const [path, entry] of this.remote) if (entry.sourceId === sourceId) this.remote.delete(path)
  }

  invalidate(source: MusicSource) {
    if (source.kind === 'jellyfin') this.clearRemote(source.id)
    else {
      this.local.clear()
      this.groups.clear()
    }
  }

  async groupedPage(
    source: Extract<CatalogSource, { kind: 'grouped' }>,
    query: CatalogQuery,
    next: string | null,
    signal: AbortSignal
  ): Promise<BrowsePage> {
    const offset = Number(next ?? 0)
    const destination = query.location.kind === 'collection' ? query.location.destination : undefined
    const collection: GroupCollection | undefined =
      destination && 'group' in destination
        ? destination.kind === 'artist'
          ? { kind: 'artist', id: destination.group }
          : { kind: 'album', id: destination.group, copyId: destination.copyId }
        : undefined
    const sourceIds = source.sources.map(({ id }) => id)
    const local = sourceIds.length === 1 && sourceIds[0] === 'local'
    const window: GroupWindow = {
      sourceIds,
      collection,
      collapse: true,
      view: query.view,
      direction: 'asc',
      sort: 'default',
      q: query.search,
      offset,
      limit: PAGE_SIZE,
    }
    const params = new URLSearchParams({ view: query.view, offset: String(offset), q: query.search })
    if (collection) {
      params.set('kind', collection.kind)
      params.set('group', collection.id)
      if (collection.kind === 'album' && collection.copyId) params.set('copy', collection.copyId)
    }
    const localPath = `/api/catalog/groups/local?${params}`
    const key = JSON.stringify(window)
    const saved = this.groups.get(key)
    if (saved && Date.now() < saved.expires && !signal.aborted) return saved.page
    const generation = this.remoteGeneration
    const fallback = local && !collection && !next
    const { page, offline } = await this.request(
      local ? localPath : '/api/catalog/groups',
      signal,
      async (response) => {
        if (fallback && [404, 503].includes(response.status)) return { page: undefined, offline: false }
        assertResponse(response, !local)
        return {
          page: (await response.json()) as GroupPage,
          offline: response.headers.get('x-jukebox-offline') === 'true',
        }
      },
      local
        ? undefined
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: key,
          }
    )
    if (!page) return this.page(source.sources[0], query, next, signal)
    if (!Array.isArray(page.items) || !Number.isSafeInteger(page.revision))
      throw new CatalogError('unavailable', 'Could not load the grouped library.')
    const rows: CatalogRow[] = page.items.map((item) => {
      if (item.kind !== query.view) throw new Error('Unexpected library response.')
      switch (item.kind) {
        case 'artists':
          return {
            kind: 'artists',
            key: item.id,
            group: { kind: 'artist', group: item.id },
            artist: { name: item.name, value: item.id, albumCount: item.albumCount, trackCount: item.trackCount },
          }
        case 'albums': {
          const copy = item.copies[0]
          if (!copy || item.copies.some(({ sourceId }) => !sourceIds.includes(sourceId)))
            throw new Error('Album source is outside the library.')
          const remote = copy.sourceId !== 'local'
          const cover = remote
            ? `/api/jellyfin/${encodeURIComponent(copy.id)}/artwork`
            : item.coverTrack
              ? `/api/tracks/${encodeURIComponent(item.coverTrack)}/artwork`
              : undefined
          return {
            kind: 'albums',
            key: page.collapse ? item.id : copy.id,
            group: { kind: 'album', group: item.id, copyId: page.collapse ? undefined : copy.id },
            album: {
              name: item.name,
              value: item.id,
              artist: item.artist,
              artistValue: '',
              date: String(item.year ?? ''),
              trackCount: item.trackCount,
            },
            copies: item.copies,
            cover,
            showSource: !page.collapse || (remote && sourceIds.length > 1),
          }
        }
        case 'tracks': {
          const track = 'kind' in item.track ? mobileJellyfinTrack(item.track) : normalizeTrack(item.track)
          if (
            item.copies.some(({ sourceId }) => !sourceIds.includes(sourceId)) ||
            item.copies[0]?.id !== track.id ||
            Boolean(track.remoteState) !== (item.copies[0].sourceId !== 'local')
          )
            throw new Error('Song source is outside the library.')
          return { kind: 'tracks', key: track.id, track, copies: item.copies, showSource: !page.collapse }
        }
      }
    })
    const result = {
      ...offsetPage(offset, rows, page.total, String(page.revision), offline),
      indexing: page.indexing,
      sourceUnavailable: page.sourceUnavailable,
      copies: page.collection?.copies,
      grouped: true,
    }
    if (
      !signal.aborted &&
      generation === this.remoteGeneration &&
      !offline &&
      !page.indexing &&
      !page.sourceUnavailable
    ) {
      this.groups.delete(key)
      this.groups.set(key, { expires: Date.now() + 15_000, page: result })
      if (this.groups.size > 12) this.groups.delete(this.groups.keys().next().value!)
    }
    if (!signal.aborted && !local && !collection && !offset && !query.search && sourceIds.includes('local'))
      void this.warmLocalFirstPage(localPath)
    return result
  }

  private async warmLocalFirstPage(path: string) {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker?.controller || this.offlineWarmup.has(path)) return
    this.offlineWarmup.add(path)
    try {
      const cache = await caches.open(LIBRARY_CACHE)
      if (await cache.match(path)) return
      const fetcher = this.fetcher
      const response = await fetcher(path)
      await response.body?.cancel()
    } catch {
      // Browsing works when offline storage is unavailable.
    } finally {
      this.offlineWarmup.delete(path)
    }
  }

  private async request<T>(
    path: string,
    signal: AbortSignal,
    read: (response: Response) => Promise<T>,
    init?: RequestInit
  ): Promise<T> {
    const request = new AbortController()
    const abort = () => request.abort()
    if (signal.aborted) abort()
    signal.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(abort, 8000)
    const fetcher = this.fetcher
    try {
      const response = await fetcher(path, { ...init, cache: 'no-store', signal: request.signal })
      return await read(response)
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
    }
  }

  private remoteJson<T>(path: string, signal: AbortSignal): Promise<T> {
    return this.request(path, signal, async (response) => {
      assertResponse(response, true)
      return await response.json()
    })
  }

  async libraries(signal: AbortSignal): Promise<JellyfinLibrary[]> {
    const libraries = await this.remoteJson<JellyfinLibrary[]>('/api/jellyfin/libraries', signal)
    if (!Array.isArray(libraries)) throw new Error('Invalid music-library response.')
    return libraries.filter((library) => library && typeof library.name === 'string' && typeof library.id === 'string')
  }

  async page(source: MusicSource, query: CatalogQuery, next: string | null, signal: AbortSignal): Promise<BrowsePage> {
    const { view, search, location } = query
    const destination = location.kind === 'collection' ? location.destination : undefined
    const offset = Number(next ?? 0)
    if (source.kind === 'jellyfin') {
      const params = new URLSearchParams({
        library: source.libraryId,
        sourceId: source.id,
        kind: view,
        search,
        offset: String(offset),
        limit: String(PAGE_SIZE),
      })
      if (destination && 'source' in destination) {
        const identity = parseJellyfinId(destination.id)
        if (!identity || source.id !== `jf_${identity.key}_${identity.library}`)
          throw new CatalogError('denied', 'This collection belongs to a different Jellyfin library.')
        params.set(destination.kind, identity.item)
      }
      const path = `/api/jellyfin/items?${params}`
      const stored = this.remote.get(path)
      if (stored && Date.now() < stored.expires) return stored.page
      const generation = this.remoteGeneration
      const page = await this.remoteJson<JellyfinPage>(path, signal)
      const result = jellyfinPage(source, view, offset, page)
      if (!signal.aborted && !result.indexing && generation === this.remoteGeneration) {
        this.remote.delete(path)
        this.remote.set(path, { sourceId: source.id, page: result, expires: Date.now() + 20_000 })
        const first = this.remote.keys().next()
        if (this.remote.size > 24 && !first.done) this.remote.delete(first.value)
      }
      return result
    }

    const params = new URLSearchParams({ limit: String(PAGE_SIZE), q: search })
    if (destination && !('source' in destination) && !('group' in destination)) {
      if (destination.kind === 'album') {
        params.set('album', destination.album)
        params.set('compilation', String(!destination.artist))
      }
      if (destination.artist) params.set('artist', destination.artist)
    }
    if (view !== 'tracks') params.set('offset', String(offset))
    else if (next) params.set('cursor', next)
    const response = await this.local.get(`/api/${view}?${params}`)
    assertResponse(response)
    const body = await response.json()
    const offline = response.headers.get('x-jukebox-offline') === 'true'
    if (view !== 'tracks')
      return offsetPage(offset, aggregateRows(view, body.items), body.total, String(body.revision), offline)
    return localTrackPage(
      body,
      response.headers.get('x-jukebox-catalog-revision') || '',
      response.headers.get('x-jukebox-next-cursor'),
      offline
    )
  }
}
