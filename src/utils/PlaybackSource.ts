import type { PlaybackSource, Song } from '~/App'
import { libraryDestinationHref } from '~/services/library-destination'

export interface PlaybackSourceCopy {
  description: string
  heading: string
  href: string
  searchTerm?: string
}

function uniformValue(songs: Song[], field: 'album' | 'artist'): string {
  const values = new Set(songs.map((song) => song[field].trim()).filter(Boolean))
  return values.size === 1 ? [...values][0] : ''
}

export function playbackSourceCopy(source: PlaybackSource | undefined, songs: Song[]): PlaybackSourceCopy {
  const remote = songs.length > 0 && songs.every((song) => song.id.startsWith('jf_'))
  const albumHref = (album: string) =>
    remote ? libraryDestinationHref({ kind: 'album', album, source: 'jellyfin' }) : '/albums/'
  const artistHref = (artist: string) =>
    remote ? libraryDestinationHref({ kind: 'artist', artist, source: 'jellyfin' }) : '/artists/'
  if (source?.kind === 'album') {
    return {
      heading: `From ${source.label}`,
      description: 'Continuing this album',
      href: albumHref(source.label),
      searchTerm: source.label,
    }
  }
  if (source?.kind === 'artist') {
    return {
      heading: `More from ${source.label}`,
      description: 'Continuing this artist selection',
      href: artistHref(source.label),
      searchTerm: source.label,
    }
  }
  if (source?.kind === 'playlist') {
    return { heading: `From ${source.label}`, description: 'Continuing this playlist', href: '/playlists/' }
  }
  if (source?.kind === 'collection') {
    return { heading: `From ${source.label}`, description: 'Continuing this collection', href: '/playlists/' }
  }
  if (source?.kind === 'folder') {
    return { heading: `From ${source.label}`, description: 'Continuing this folder', href: '/storage/' }
  }
  if (source?.kind === 'library') {
    return {
      heading: 'From your library',
      description: 'Continuing your current library order',
      href: remote ? '/jellyfin/' : '/',
    }
  }

  const album = uniformValue(songs, 'album')
  if (album)
    return { heading: `From ${album}`, description: 'Continuing this album', href: albumHref(album), searchTerm: album }
  const artist = uniformValue(songs, 'artist')
  if (artist) {
    return {
      heading: `More from ${artist}`,
      description: 'Continuing this artist selection',
      href: artistHref(artist),
      searchTerm: artist,
    }
  }
  return {
    heading: 'From your library',
    description: 'Continuing your current library order',
    href: remote ? '/jellyfin/' : '/',
  }
}
