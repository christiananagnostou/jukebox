import { describe, expect, it } from 'vitest'

import { librarySearchScope } from './library-search'

const url = (path: string) => new URL(path, 'https://jukebox.invalid')
const albumId = 'jf_1234567890abcdef_a1_ab'
const artistId = 'jf_1234567890abcdef_a1_ac'

describe('shared library search', () => {
  it('carries the same library term through all five browse destinations', () => {
    expect(librarySearchScope(url('/songs/'))?.key).toBe(librarySearchScope(url('/albums/'))?.key)
    expect(librarySearchScope(url('/jellyfin/#view=tracks'))).toEqual(librarySearchScope(url('/jellyfin/')))
    expect(librarySearchScope(url('/jellyfin/'))?.key).toBe(librarySearchScope(url('/artists/'))?.key)
    for (const path of ['/storage/', '/playlists/']) {
      expect(librarySearchScope(url(path))?.key).toBe(librarySearchScope(url('/songs/'))?.key)
    }
  })

  it('uses one collection filter per exact destination and keeps it across the artist tabs', () => {
    const album = librarySearchScope(url(`/jellyfin/album/#id=${albumId}`))
    const artist = librarySearchScope(url(`/jellyfin/artist/#id=${artistId}`))
    expect(album?.key).not.toBe(artist?.key)
    expect(album?.placeholder).toBe(librarySearchScope(url('/albums/view/#artist=Performer&album=Album'))?.placeholder)
    expect(librarySearchScope(url(`/jellyfin/artist/#id=${artistId}&view=tracks`))).toEqual(artist)
  })

  it('avoids searchable controls on tools and incomplete detail links', () => {
    for (const path of ['/settings/library/', '/import/', '/jellyfin/album/#id=invalid', '/albums/view/'])
      expect(librarySearchScope(url(path))).toBeUndefined()
  })
})
