import { describe, expect, it } from 'vitest'

import { trackArtwork, streamUrl } from '../mobile/model'
import { jellyfinError, jellyfinItemId, jellyfinSong } from './jellyfin'
import {
  artistCredits,
  libraryDestinationHref,
  parseJellyfinDestination,
  trackMetadataDestinations,
} from './library-destination'

const id = 'jf_1234567890abcdef_a1_aa'
const albumId = 'jf_1234567890abcdef_a1_ab'
const artistId = 'jf_1234567890abcdef_a1_ac'
describe('Jellyfin playback identity', () => {
  it('maps music into the existing player without server credentials or file paths', () => {
    const song = jellyfinSong({
      id,
      name: 'Synthetic song',
      kind: 'tracks',
      album: 'Synthetic album',
      albumId,
      artist: 'Synthetic artist',
      artists: [{ name: 'Synthetic artist', id: artistId }],
      duration: '2:00',
      trackNumber: 1,
      year: 2001,
    })
    expect(song.id).toBe(id)
    expect(song.date).toBe('2001')
    expect(song.path).toBe('')
    expect(song.title).toBe('Synthetic song')
    expect(streamUrl(song)).toBe(`/api/jellyfin/${id}/stream`)
    expect(trackArtwork(song)).toBe(`/api/jellyfin/${id}/artwork`)
    expect(streamUrl({ ...song, id: 'local-1' })).toBe('/api/tracks/local-1/stream')
    const destination = trackMetadataDestinations(song).album!
    const href = libraryDestinationHref(destination)
    expect(href).toBe(`/albums/view/#id=${albumId}`)
    expect(parseJellyfinDestination(new URL(href, 'https://jukebox.invalid'), 'album')).toEqual(destination)
    expect(libraryDestinationHref(trackMetadataDestinations(song).artist!)).toBe(`/artists/view/#id=${artistId}`)
  })
  it('links each credited performer and keeps unlinked metadata readable', () => {
    const credits = artistCredits({
      id,
      artist: 'Singer, Jr., Band',
      jellyfinArtists: [
        { name: 'Singer, Jr.', id: artistId },
        { name: 'Band', id: '' },
      ],
    })
    expect(credits).toEqual([
      { name: 'Singer, Jr.', destination: { kind: 'artist', id: artistId, source: 'jellyfin' } },
      { name: 'Band', destination: undefined },
    ])
    expect(trackMetadataDestinations({ id, artist: 'Singer, Jr.', album: 'A duplicate title' })).toEqual({
      album: undefined,
      artist: undefined,
    })
  })
  it('rejects arbitrary paths and malformed identities', () => {
    expect(jellyfinItemId(id)).toBe('aa')
    for (const value of ['../../Books', 'https://music.example.test', 'jf_a_b_c', 'jf_1234567890abcdef_a1_aa?secret'])
      expect(jellyfinItemId(value)).toBe('')
    expect(jellyfinError('private transport internals')).not.toContain('private transport internals')
  })
})
