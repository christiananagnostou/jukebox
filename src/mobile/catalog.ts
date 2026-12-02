import { createLibraryClient } from '../../src-tauri/src/remote_access/data-cache.js'
import { normalizeTrack } from '../../src-tauri/src/remote_access/player-core.js'
import { parseJellyfinId } from '../jellyfin/model'
import type { JellyfinLibrary, JellyfinPage } from '../jellyfin/model'
import type { JellyfinMusicSource, MusicSource } from '../services/music-sources'
import { mobileJellyfinTrack } from './model'
import type { Album, Artist, BrowseLocation, BrowsePage, CatalogRow, View } from './model'

const PAGE_SIZE = 50

export interface CatalogQuery {
  location: BrowseLocation
  view: View
  search: string
}

type LocalSearchPage = {
  items: unknown[]
  revision: number
  total?: number
  nextCursor?: string | null
}

export interface MixedSearchPage {
  local: LocalSearchPage
  jellyfin: Record<string, JellyfinPage | { code: string; message: string }>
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
  private mixed = new Map<string, { expires: number; page: MixedSearchPage }>()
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
    this.mixed.clear()
    if (!sourceId) this.remote.clear()
    else for (const [path, entry] of this.remote) if (entry.sourceId === sourceId) this.remote.delete(path)
  }

  invalidate(source: MusicSource) {
    if (source.kind === 'jellyfin') this.clearRemote(source.id)
    else {
      this.local.clear()
      this.mixed.clear()
    }
  }

  private async remoteJson<T>(path: string, signal: AbortSignal): Promise<T> {
    const request = new AbortController()
    const abort = () => request.abort()
    if (signal.aborted) abort()
    signal.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(abort, 8000)
    const fetcher = this.fetcher
    try {
      const response = await fetcher(path, { cache: 'no-store', signal: request.signal })
      assertResponse(response, true)
      return await response.json()
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
    }
  }

  async libraries(signal: AbortSignal): Promise<JellyfinLibrary[]> {
    const libraries = await this.remoteJson<JellyfinLibrary[]>('/api/jellyfin/libraries', signal)
    if (!Array.isArray(libraries)) throw new Error('Invalid music-library response.')
    return libraries.filter((library) => library && typeof library.name === 'string' && typeof library.id === 'string')
  }

  async search(sources: JellyfinMusicSource[], view: View, q: string, signal: AbortSignal): Promise<MixedSearchPage> {
    const params = new URLSearchParams({ kind: view, q, sources: sources.map(({ id }) => id).join(',') })
    const path = `/api/catalog/search?${params}`
    const stored = this.mixed.get(path)
    if (stored && Date.now() < stored.expires) return stored.page
    const generation = this.remoteGeneration
    const page = await this.remoteJson<MixedSearchPage>(path, signal)
    if (!page.local || !page.jellyfin) throw new Error('Invalid catalog search response.')
    if (
      !signal.aborted &&
      generation === this.remoteGeneration &&
      sources.every(({ id }) => {
        const result = page.jellyfin[id]
        return result && !('code' in result) && !result.indexing
      })
    ) {
      this.mixed.delete(path)
      this.mixed.set(path, { page, expires: Date.now() + 20_000 })
      const first = this.mixed.keys().next()
      if (this.mixed.size > 8 && !first.done) this.mixed.delete(first.value)
    }
    return page
  }

  searchPage(result: MixedSearchPage, source: MusicSource, view: View): BrowsePage {
    if (source.kind === 'local') {
      const { items, total, nextCursor, revision } = result.local
      return view === 'tracks'
        ? localTrackPage(items, String(revision), nextCursor ?? null, false)
        : offsetPage(0, aggregateRows(view, items as (Album | Artist)[]), total ?? -1, String(revision))
    }
    const page = result.jellyfin[source.id]
    if (!page) throw new Error('The Jellyfin search response did not include this library.')
    if ('code' in page) {
      if (page.code === 'disconnected' || page.code === 'expired')
        throw new CatalogError('disconnected', 'Enable mobile sharing in desktop Library settings.')
      if (page.code === 'access_denied' || page.code === 'item_missing')
        throw new CatalogError(
          'denied',
          'This Jellyfin library is unavailable. Check access in desktop Library settings.'
        )
      throw new CatalogError('unavailable', page.message)
    }
    return jellyfinPage(source, view, 0, page)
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
    if (destination && !('source' in destination)) {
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
