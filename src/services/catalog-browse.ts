import type { JellyfinItem } from '~/jellyfin/model'
import { jellyfinBrowseCache } from '~/services/jellyfin'
import type { AggregateQuery, LiveOffsetPage } from '~/services/library-client'
import type { JellyfinMusicSource } from '~/services/music-sources'

export async function queryJellyfinCatalog<Item>(
  source: JellyfinMusicSource,
  kind: JellyfinItem['kind'],
  query: AggregateQuery,
  mapItem: (item: JellyfinItem) => Item
): Promise<LiveOffsetPage<Item>> {
  const page = await jellyfinBrowseCache.load({
    library: source.libraryId,
    sourceId: source.id,
    kind,
    descending: query.direction === 'desc',
    search: query.q,
    album: '',
    artist: query.artist ?? '',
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
