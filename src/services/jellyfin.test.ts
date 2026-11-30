import { describe, expect, it } from 'vitest'
import { jellyfinError, jellyfinItemId, jellyfinSong } from './jellyfin'
import { trackArtwork, streamUrl } from '../mobile/model'
import { libraryDestinationHref, trackMetadataDestinations } from './library-destination'

const id = 'jf_1234567890abcdef_a1_aa'
describe('Jellyfin playback identity', () => {
  it('maps music into the existing player without server credentials or file paths', () => {
    const song = jellyfinSong({
      id,
      name: 'Synthetic song',
      kind: 'tracks',
      album: 'Synthetic album',
      artist: 'Synthetic artist',
      duration: '2:00',
      trackNumber: 1,
    })
    expect(song.id).toBe(id)
    expect(song.path).toBe('')
    expect(song.title).toBe('Synthetic song')
    expect(streamUrl(song)).toBe(`/api/jellyfin/${id}/stream`)
    expect(trackArtwork(song)).toBe(`/api/jellyfin/${id}/artwork`)
    expect(streamUrl({ ...song, id: 'local-1' })).toBe('/api/tracks/local-1/stream')
    const destination = trackMetadataDestinations(song).album!
    expect(libraryDestinationHref(destination)).toContain('/jellyfin/?view=albums&search=')
  })
  it('rejects arbitrary paths and malformed identities', () => {
    expect(jellyfinItemId(id)).toBe('aa')
    for (const value of ['../../Books', 'https://music.example.test', 'jf_a_b_c', 'jf_1234567890abcdef_a1_aa?secret'])
      expect(jellyfinItemId(value)).toBe('')
    expect(jellyfinError('private transport internals')).not.toContain('private transport internals')
  })
})
