import type { AlbumSummary } from '~/App'
import type { TrackQuery } from '~/services/library-client'

const MAX_EXACT_METADATA_LENGTH = 1_024

export type LibraryDestination = (
  { kind: 'artist'; artist: string } | { kind: 'album'; album: string; artist?: string }
) & { source?: 'jellyfin' }

export interface TrackMetadataDestinations {
  album?: LibraryDestination
  artist?: LibraryDestination
}

function isValidExactMetadata(value: string): boolean {
  const length = [...value].length
  return Boolean(value.trim()) && length <= MAX_EXACT_METADATA_LENGTH
}

function readSingleParameter(parameters: URLSearchParams, name: string): string | undefined {
  const values = parameters.getAll(name)
  if (values.length !== 1 || !isValidExactMetadata(values[0])) return undefined
  return values[0]
}

export function artistDestination(artist: string): LibraryDestination | undefined {
  return isValidExactMetadata(artist) ? { kind: 'artist', artist } : undefined
}

export function albumDestination(artist: string, album: string): LibraryDestination | undefined {
  return isValidExactMetadata(artist) && isValidExactMetadata(album) ? { kind: 'album', album, artist } : undefined
}

export function compilationAlbumDestination(album: string): LibraryDestination | undefined {
  return isValidExactMetadata(album) ? { kind: 'album', album } : undefined
}

export function albumSummaryDestination(
  album: Pick<AlbumSummary, 'artistValue' | 'isCompilation' | 'value'>
): LibraryDestination | undefined {
  return album.isCompilation
    ? compilationAlbumDestination(album.value)
    : albumDestination(album.artistValue, album.value)
}

export function albumSummaryTrackQuery(
  album: Pick<AlbumSummary, 'artistValue' | 'isCompilation' | 'value'>
): Omit<TrackQuery, 'cursor' | 'limit'> | undefined {
  const destination = albumSummaryDestination(album)
  return destination ? focusedCollectionQuery(destination) : undefined
}

export function trackMetadataDestinations(track: {
  id?: string
  album: string
  artist: string
  compilation?: number
}): TrackMetadataDestinations {
  const destinations: TrackMetadataDestinations = {
    album: track.compilation ? compilationAlbumDestination(track.album) : albumDestination(track.artist, track.album),
    artist: artistDestination(track.artist),
  }
  if (track.id?.startsWith('jf_')) {
    if (destinations.album) destinations.album.source = 'jellyfin'
    if (destinations.artist) destinations.artist.source = 'jellyfin'
  }
  return destinations
}

export function libraryDestinationHref(destination: LibraryDestination): string {
  if (destination.source === 'jellyfin')
    return `/jellyfin/?${new URLSearchParams({ view: destination.kind === 'album' ? 'albums' : 'artists', search: destination.kind === 'album' ? destination.album : destination.artist })}`
  const parameters = new URLSearchParams()
  if (destination.artist) parameters.set('artist', destination.artist)
  if (destination.kind === 'album') parameters.set('album', destination.album)
  return `/${destination.kind === 'album' ? 'albums' : 'artists'}/view/#${parameters.toString()}`
}

export function libraryDestinationParameters(url: URL): URLSearchParams {
  return url.hash ? new URLSearchParams(url.hash.slice(1)) : url.searchParams
}

export function parseLibraryDestination(
  parameters: URLSearchParams,
  expectedKind: LibraryDestination['kind']
): LibraryDestination | undefined {
  if (expectedKind === 'artist') {
    const artist = readSingleParameter(parameters, 'artist')
    if (!artist) return undefined
    return parameters.has('album') ? undefined : { kind: 'artist', artist }
  }

  const album = readSingleParameter(parameters, 'album')
  if (!album) return undefined
  const artist = parameters.has('artist') ? readSingleParameter(parameters, 'artist') : undefined
  if (parameters.has('artist') && !artist) return undefined
  return artist ? { kind: 'album', album, artist } : { kind: 'album', album }
}

export function focusedCollectionQuery(destination: LibraryDestination): Omit<TrackQuery, 'cursor' | 'limit'> {
  return {
    ...(destination.kind === 'album' ? { album: destination.album } : {}),
    ...(destination.artist ? { artist: destination.artist } : {}),
    direction: 'asc',
    q: '',
    sort: destination.kind === 'album' ? 'track' : 'default',
  }
}

export function libraryDestinationLabel(destination: LibraryDestination): string {
  return destination.kind === 'album' ? destination.album : destination.artist
}
