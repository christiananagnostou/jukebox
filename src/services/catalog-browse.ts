import type { JellyfinItem, JellyfinQuery } from '~/jellyfin/model'
import { jellyfinBrowseCache } from '~/services/jellyfin'
import type { AggregateQuery, LiveOffsetPage } from '~/services/library-client'
import type { JellyfinMusicSource } from '~/services/music-sources'

export function jellyfinCatalogQuery(
  source: JellyfinMusicSource,
  kind: JellyfinItem['kind'],
  query: Omit<AggregateQuery, 'offset' | 'limit'>
): Omit<JellyfinQuery, 'offset' | 'limit'> {
  return {
    library: source.libraryId,
    sourceId: source.id,
    kind,
    descending: query.direction === 'desc',
    search: query.q,
    album: '',
    artist: query.artist ?? '',
  }
}

export async function queryJellyfinCatalog<Item>(
  source: JellyfinMusicSource,
  kind: JellyfinItem['kind'],
  query: AggregateQuery,
  mapItem: (item: JellyfinItem) => Item
): Promise<LiveOffsetPage<Item>> {
  const page = await jellyfinBrowseCache.load({
    ...jellyfinCatalogQuery(source, kind, query),
    offset: query.offset,
    limit: query.limit,
  })
  return {
    kind: 'live',
    total: page.total,
    items: page.items.map(mapItem),
    itemIds: page.items.map((item) => item.id),
  }
}
