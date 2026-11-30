import {
  AGGREGATE_PAGE_SIZE,
  type AggregateCatalogSnapshot,
  type AggregatePage,
  type AggregateQuery,
} from '~/services/library-client'
import type { JellyfinItem, JellyfinQuery, JellyfinPage } from './model'

type BrowseScope = Omit<JellyfinQuery, 'offset' | 'limit'>
type FetchPage = (query: JellyfinQuery) => Promise<JellyfinPage>

const MAX_CACHED_PAGES = 18
const PAGE_LIFETIME_MS = 60_000

export type JellyfinBrowseContext = BrowseScope & {
  albumName: string
  artistName: string
  scrollTop: number
}

function queryScope({ library, kind, search, album, artist }: BrowseScope): BrowseScope {
  return { library, kind, search: search.trim(), album, artist }
}

export function jellyfinScopeKey(scope: BrowseScope): string {
  return JSON.stringify(queryScope(scope))
}

export function captureBrowseContext(state: JellyfinBrowseContext): JellyfinBrowseContext {
  const { library, kind, search, album, artist, albumName, artistName, scrollTop } = state
  return { library, kind, search, album, artist, albumName, artistName, scrollTop }
}

export function applyBrowseSearch(state: JellyfinBrowseContext & { restoreTop: number }, search: string): boolean {
  if (state.search === search) return false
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
  expires: number
}

/** Metadata only, in memory for one mounted Jellyfin browser. */
export class JellyfinPageCache {
  private readonly pages = new Map<string, CachedPage>()
  private readonly pending = new Map<string, Promise<JellyfinPage>>()

  constructor(
    private readonly fetchPage: FetchPage,
    private readonly now = Date.now
  ) {}

  load(query: JellyfinQuery): Promise<JellyfinPage> {
    const scope = jellyfinScopeKey(query)
    const { offset, limit } = query
    const key = JSON.stringify([scope, offset, limit])
    const cached = this.pages.get(key)
    this.pages.delete(key)
    if (cached && cached.expires > this.now()) {
      this.pages.set(key, cached)
      return Promise.resolve(cached.page)
    }
    const pending = this.pending.get(key)
    if (pending) return pending
    const request = this.fetchPage(query)
      .then((page) => {
        if (this.pending.get(key) === request) {
          this.pages.set(key, { scope, offset, limit, page, expires: this.now() + PAGE_LIFETIME_MS })
          if (this.pages.size > MAX_CACHED_PAGES) this.pages.delete(this.pages.keys().next().value!)
        }
        return page
      })
      .finally(() => {
        if (this.pending.get(key) === request) this.pending.delete(key)
      })
    this.pending.set(key, request)
    return request
  }

  snapshot(scope: BrowseScope, revision: number): AggregateCatalogSnapshot<JellyfinItem> | undefined {
    const key = jellyfinScopeKey(scope)
    const now = this.now()
    const retained = [...this.pages.entries()].filter(
      ([, entry]) => entry.scope === key && entry.limit === AGGREGATE_PAGE_SIZE && entry.expires > now
    )
    const first = retained.find(([, entry]) => entry.offset === 0)?.[1]
    if (!first) return
    const pages: Record<string, JellyfinItem[]> = {}
    for (const [cacheKey, entry] of retained) {
      if (entry.page.total !== first.page.total) continue
      pages[String(entry.offset / AGGREGATE_PAGE_SIZE)] = entry.page.items
      this.pages.delete(cacheKey)
      this.pages.set(cacheKey, entry)
    }
    return { pages, revision, total: first.page.total }
  }

  clear(): void {
    this.pages.clear()
    this.pending.clear()
  }
}
