import type { AlbumSummary, Song } from '~/App'
import { parseJellyfinId } from '~/jellyfin/model'
import type { TrackQueryScope } from '~/services/library-client'

const MAX_EXACT_METADATA_LENGTH = 1_024

export type LocalLibraryDestination =
  | { kind: 'artist'; artist: string }
  | { kind: 'album'; album: string; artist?: string }

export interface JellyfinDestination {
  kind: LocalLibraryDestination['kind']
  source: 'jellyfin'
  id: string
}

export interface GroupDestination {
  kind: LocalLibraryDestination['kind']
  group: string
  copyId?: string
}

export type LibraryDestination = LocalLibraryDestination | JellyfinDestination | GroupDestination

export interface TrackMetadataDestinations {
  album?: LibraryDestination
  artist?: LibraryDestination
}

export interface ArtistCredit {
  name: string
  destination?: LibraryDestination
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

export function artistDestination(artist: string): LocalLibraryDestination | undefined {
  return isValidExactMetadata(artist) ? { kind: 'artist', artist } : undefined
}

export function albumDestination(artist: string, album: string): LocalLibraryDestination | undefined {
  return isValidExactMetadata(artist) && isValidExactMetadata(album) ? { kind: 'album', album, artist } : undefined
}

export function compilationAlbumDestination(album: string): LocalLibraryDestination | undefined {
  return isValidExactMetadata(album) ? { kind: 'album', album } : undefined
}

export function albumSummaryDestination(
  album: Pick<AlbumSummary, 'artistValue' | 'isCompilation' | 'value'>
): LocalLibraryDestination | undefined {
  return album.isCompilation
    ? compilationAlbumDestination(album.value)
    : albumDestination(album.artistValue, album.value)
}

export function albumSummaryTrackQuery(
  album: Pick<AlbumSummary, 'artistValue' | 'isCompilation' | 'value'>
): TrackQueryScope | undefined {
  const destination = albumSummaryDestination(album)
  return destination ? focusedCollectionQuery(destination) : undefined
}

type TrackMetadata = {
  id?: string
  album: string
  artist: string
  compilation?: number
  jellyfinAlbumId?: Song['jellyfinAlbumId']
  jellyfinArtists?: Song['jellyfinArtists']
}

export function jellyfinDestination(kind: JellyfinDestination['kind'], id: string | undefined) {
  return id && parseJellyfinId(id) ? ({ kind, id, source: 'jellyfin' } as const) : undefined
}

export function trackMetadataDestinations(track: TrackMetadata): TrackMetadataDestinations {
  if (track.id?.startsWith('jf_')) {
    const artist = track.jellyfinArtists?.find((credit) => credit.name === track.artist)
    return {
      album: jellyfinDestination('album', track.jellyfinAlbumId),
      artist: jellyfinDestination('artist', artist?.id),
    }
  }
  return {
    album: track.compilation ? compilationAlbumDestination(track.album) : albumDestination(track.artist, track.album),
    artist: artistDestination(track.artist),
  }
}

export function artistCredits(track: Pick<TrackMetadata, 'id' | 'artist' | 'jellyfinArtists'>): ArtistCredit[] {
  if (track.id?.startsWith('jf_')) {
    if (!track.jellyfinArtists?.length) return [{ name: track.artist, destination: undefined }]
    return track.jellyfinArtists.map((credit) => ({
      name: credit.name,
      destination: jellyfinDestination('artist', credit.id),
    }))
  }
  return [{ name: track.artist, destination: artistDestination(track.artist) }]
}

export function jellyfinBrowseHref(view: 'albums' | 'artists' | 'tracks') {
  return `/jellyfin/#view=${view}`
}

export function libraryDestinationHref(destination: LibraryDestination): string {
  const route = destination.kind === 'album' ? 'albums' : 'artists'
  if ('group' in destination) {
    const parameters = new URLSearchParams({ group: destination.group })
    if (destination.copyId) parameters.set('copy', destination.copyId)
    return `/${route}/view/#${parameters}`
  }
  if ('source' in destination) return `/${route}/view/#${new URLSearchParams({ id: destination.id })}`
  const parameters = new URLSearchParams()
  if (destination.artist) parameters.set('artist', destination.artist)
  if (destination.kind === 'album') parameters.set('album', destination.album)
  return `/${route}/view/#${parameters.toString()}`
}

export function parseGroupDestination(url: URL, kind: GroupDestination['kind']): GroupDestination | undefined {
  const parameters = libraryDestinationParameters(url)
  const group = readSingleParameter(parameters, 'group')
  if (!group || !new RegExp(`^${kind}_[a-f0-9]{32}$`).test(group)) return undefined
  const copyId = kind === 'album' ? readSingleParameter(parameters, 'copy') : undefined
  return { kind, group, copyId }
}

export function libraryDestinationParameters(url: URL): URLSearchParams {
  return url.hash ? new URLSearchParams(url.hash.slice(1)) : url.searchParams
}

export function parseLibraryDestination(
  parameters: URLSearchParams,
  expectedKind: LocalLibraryDestination['kind']
): LocalLibraryDestination | undefined {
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

export function parseJellyfinDestination(url: URL, kind: JellyfinDestination['kind']) {
  return jellyfinDestination(kind, readSingleParameter(libraryDestinationParameters(url), 'id'))
}

export function focusedCollectionQuery(destination: LocalLibraryDestination, search = ''): TrackQueryScope {
  return {
    ...(destination.kind === 'album' ? { album: destination.album, compilation: !destination.artist } : {}),
    ...(destination.artist ? { artist: destination.artist } : {}),
    direction: 'asc',
    q: search.trim(),
    sort: destination.kind === 'album' ? 'track' : 'default',
  }
}

export function libraryDestinationLabel(destination: LocalLibraryDestination): string {
  return destination.kind === 'album' ? destination.album : destination.artist
}
