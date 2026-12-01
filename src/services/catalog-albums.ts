import { convertFileSrc } from '@tauri-apps/api/core'

import type { AlbumSummary } from '~/App'
import type { JellyfinItem } from '~/jellyfin/model'
import { jellyfinBrowseCache } from '~/services/jellyfin'
import {
  albumSummaryDestination,
  albumSummaryTrackQuery,
  artistCredits,
  artistDestination,
  jellyfinDestination,
  type ArtistCredit,
  type LibraryDestination,
} from '~/services/library-destination'
import {
  queryAlbums,
  type AggregatePage,
  type AggregateQuery,
  type LiveOffsetPage,
  type TrackQueryScope,
} from '~/services/library-client'
import type { JellyfinMusicSource, MusicSource } from '~/services/music-sources'

interface AlbumMetadata {
  id: string
  title: string
  artist: string
  artwork?: string
  year?: string
  trackCount?: number
  destination?: LibraryDestination
  credits: ArtistCredit[]
}

export type CatalogAlbum = AlbumMetadata &
  ({ kind: 'local'; tracks?: TrackQueryScope } | { kind: 'jellyfin'; source: JellyfinMusicSource; item: JellyfinItem })

function localAlbum(album: AlbumSummary): CatalogAlbum {
  return {
    kind: 'local',
    id: JSON.stringify([album.isCompilation, album.artistValue, album.value]),
    title: album.name,
    artist: album.artist,
    artwork: album.visualsPath ? convertFileSrc(album.visualsPath) : undefined,
    year: album.date,
    trackCount: album.trackCount,
    destination: albumSummaryDestination(album),
    credits: [
      { name: album.artist, destination: album.isCompilation ? undefined : artistDestination(album.artistValue) },
    ],
    tracks: albumSummaryTrackQuery(album),
  }
}

export function jellyfinAlbum(source: JellyfinMusicSource, album: JellyfinItem): CatalogAlbum {
  return {
    kind: 'jellyfin',
    id: album.id,
    title: album.name,
    artist: album.artist,
    artwork: album.artwork,
    year: album.year?.toString(),
    credits: artistCredits({ id: album.id, artist: album.artist, jellyfinArtists: album.artists }),
    destination: jellyfinDestination('album', album.id),
    source,
    item: album,
  }
}

export async function querySourceAlbums(
  source: MusicSource,
  query: AggregateQuery
): Promise<AggregatePage<CatalogAlbum> | LiveOffsetPage<CatalogAlbum>> {
  if (source.kind === 'local') {
    const page = await queryAlbums(query)
    return { ...page, items: page.items.map(localAlbum) }
  }
  const page = await jellyfinBrowseCache.load({
    library: source.libraryId,
    sourceId: source.id,
    kind: 'albums',
    descending: query.direction === 'desc',
    search: query.q,
    album: '',
    artist: '',
    offset: query.offset,
    limit: query.limit,
  })
  return {
    kind: 'live',
    total: page.total,
    items: page.items.map((item) => jellyfinAlbum(source, item)),
    itemIds: page.items.map((item) => item.id),
  }
}
