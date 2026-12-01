import {
  AGGREGATE_PAGE_SIZE,
  type AggregateCatalogSnapshot,
  type AggregatePage,
  type AggregateQuery,
} from '~/services/library-client'
import type { JellyfinDestination } from '~/services/library-destination'
import { parseJellyfinId, type JellyfinItem, type JellyfinQuery, type JellyfinPage } from './model'

type BrowseScope = Omit<JellyfinQuery, 'offset' | 'limit'>
type FetchPage = (query: JellyfinQuery) => Promise<JellyfinPage>
type FetchCollection = (destination: JellyfinDestination) => Promise<JellyfinItem>

const MAX_CACHED_PAGES = 18
const MAX_CACHED_COLLECTIONS = 36
const MAX_PREFETCHES = 2
const CACHE_LIFETIME_MS = 5 * 60_000

function queryScope({ library, sourceId, descending, kind, search, album, artist }: BrowseScope): BrowseScope {
  return { library, sourceId, descending, kind, search: search.trim(), album, artist }
}

export function jellyfinScopeKey(scope: BrowseScope): string {
  return JSON.stringify(queryScope(scope))
}

export function applyBrowseSearch(
  state: { search: string; scrollTop: number; restoreTop: number },
  search: string
): boolean {
  if (state.search.trim() === search.trim()) return false
  state.search = search
  state.scrollTop = 0
  state.restoreTop = 0
  return true
}

// Capture scope once per controller: old responses cannot leak into a new view.
export function jellyfinPageFetcher(
  scope: BrowseScope,
  revision: number,
  queryItems: FetchPage
): (query: AggregateQuery) => Promise<AggregatePage<JellyfinItem>> {
  const context = queryScope(scope)
  return async ({ offset, limit }) => ({
    ...(await queryItems({ ...context, offset, limit })),
    revision,
  })
}

type CachedPage = {
  scope: string
  offset: number
  limit: number
  page: JellyfinPage
}

class RecentReads<Value> {
  private readonly values = new Map<string, { value: Value; expires: number }>()
  private readonly pending = new Map<string, Promise<Value>>()

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number
  ) {}

  get(key: string): Value | undefined {
    const entry = this.values.get(key)
    if (!entry) return undefined
    this.values.delete(key)
    if (entry.expires <= this.now()) return undefined
    this.values.set(key, entry)
    return entry.value
  }

  freshEntries(): Array<[string, Value]> {
    const now = this.now()
    return [...this.values].flatMap(([key, entry]) => (entry.expires > now ? [[key, entry.value]] : []))
  }

  load(key: string, read: () => Promise<Value>): Promise<Value> {
    const cached = this.get(key)
    if (cached !== undefined) return Promise.resolve(cached)
    const pending = this.pending.get(key)
    if (pending) return pending
    const request = read()
      .then((value) => {
        if (this.pending.get(key) === request) {
          this.values.set(key, { value, expires: this.now() + CACHE_LIFETIME_MS })
          if (this.values.size > this.maxEntries) this.values.delete(this.values.keys().next().value!)
        }
        return value
      })
      .finally(() => {
        if (this.pending.get(key) === request) this.pending.delete(key)
      })
    this.pending.set(key, request)
    return request
  }

  clear(): void {
    this.values.clear()
    this.pending.clear()
  }
}

const collectionKey = ({ kind, id }: JellyfinDestination) => `${kind}:${id}`

/** Bounded metadata for the active desktop session. Audio is never cached here. */
export class JellyfinBrowseCache {
  private readonly pages: RecentReads<CachedPage>
  private readonly collections: RecentReads<JellyfinItem>
  private readonly prefetching = new Set<string>()
  private generation = 0

  constructor(
    private readonly fetchPage: FetchPage,
    private readonly fetchCollection: FetchCollection,
    now = Date.now
  ) {
    this.pages = new RecentReads(MAX_CACHED_PAGES, now)
    this.collections = new RecentReads(MAX_CACHED_COLLECTIONS, now)
  }

  async load(query: JellyfinQuery): Promise<JellyfinPage> {
    const scope = jellyfinScopeKey(query)
    const { offset, limit } = query
    const entry = await this.pages.load(JSON.stringify([scope, offset, limit]), async () => ({
      scope,
      offset,
      limit,
      page: await this.fetchPage(query),
    }))
    return entry.page
  }

  collection(destination: JellyfinDestination): JellyfinItem | undefined {
    return this.collections.get(collectionKey(destination))
  }

  loadCollection(destination: JellyfinDestination): Promise<JellyfinItem> {
    return this.collections.load(collectionKey(destination), () => this.fetchCollection(destination))
  }

  async prefetch(destination: JellyfinDestination): Promise<void> {
    const identity = parseJellyfinId(destination.id)
    const key = collectionKey(destination)
    if (!identity || this.prefetching.has(key) || this.prefetching.size >= MAX_PREFETCHES) return
    const generation = this.generation
    this.prefetching.add(key)
    try {
      // Verify the exact identity in the native session before warming the scoped rows.
      await this.loadCollection(destination)
      if (generation !== this.generation) return
      await this.load({
        library: identity.library,
        kind: destination.kind === 'album' ? 'tracks' : 'albums',
        album: destination.kind === 'album' ? identity.item : '',
        artist: destination.kind === 'artist' ? identity.item : '',
        search: '',
        offset: 0,
        limit: AGGREGATE_PAGE_SIZE,
      })
    } catch {
      // Opening the page retries the read and reports any error there.
    } finally {
      this.prefetching.delete(key)
    }
  }

  snapshot(scope: BrowseScope, revision: number): AggregateCatalogSnapshot<JellyfinItem> | undefined {
    const key = jellyfinScopeKey(scope)
    const retained = this.pages
      .freshEntries()
      .filter(([, entry]) => entry.scope === key && entry.limit === AGGREGATE_PAGE_SIZE)
    const first = retained.find(([, entry]) => entry.offset === 0)?.[1]
    if (!first) return
    const pages: Record<string, JellyfinItem[]> = {}
    for (const [cacheKey, entry] of retained) {
      if (entry.page.total !== first.page.total) continue
      pages[String(entry.offset / AGGREGATE_PAGE_SIZE)] = entry.page.items
      this.pages.get(cacheKey)
    }
    return { pages, revision, total: first.page.total }
  }

  clear(): void {
    this.generation += 1
    this.pages.clear()
    this.collections.clear()
  }
}
