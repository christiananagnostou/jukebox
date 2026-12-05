import { describe, expect, it } from 'vitest'

import type { JellyfinItem, JellyfinPlaylistDetail, JellyfinPlaylistEntry } from './model'
import { jellyfinPlaylistMatches, jellyfinPlaylistPlayback } from './playlists'

const first = 'jf_0123456789abcdef0123456789abcdef_a1_01'
const second = 'jf_0123456789abcdef0123456789abcdef_a2_01'
const rows: JellyfinPlaylistEntry[] = [
  { state: 'playable', trackId: first },
  { state: 'unsupported_media' },
  { state: 'unavailable_track' },
  { state: 'playable', trackId: second },
]
const makeTrack = (id: string, name: string): JellyfinItem => ({
  id,
  name,
  kind: 'tracks',
  artist: 'Fixture Artist',
  album: 'Album',
  duration: '0:30',
  trackNumber: 1,
})

describe('Jellyfin playlist playback', () => {
  it('preserves every playable occurrence and exact position across all five-entry sequences', () => {
    const tracks = { [first]: makeTrack(first, 'First song'), [second]: makeTrack(second, 'Second song') }
    for (let sequence = 0; sequence < rows.length ** 5; sequence += 1) {
      const entries = Array.from({ length: 5 }, (_, i) => rows[Math.floor(sequence / rows.length ** i) % rows.length])
      const detail: JellyfinPlaylistDetail = { entries, tracks, revision: 'fixture', canReorder: false }
      const expected = entries
        .map((entry, position) => ({ entry, position }))
        .filter(
          (item): item is { entry: Extract<JellyfinPlaylistEntry, { state: 'playable' }>; position: number } =>
            item.entry.state === 'playable'
        )
      expect(jellyfinPlaylistPlayback(detail)?.song.id).toBe(expected[0]?.entry.trackId)
      for (let position = 0; position <= entries.length; position += 1) {
        const playback = jellyfinPlaylistPlayback(detail, position)
        const index = expected.findIndex((item) => item.position === position)
        if (index < 0) expect(playback).toBeUndefined()
        else {
          expect(playback?.index).toBe(index)
          expect(playback?.song.id).toBe(expected[index].entry.trackId)
          expect(playback?.trackIds).toEqual(expected.map(({ entry }) => entry.trackId))
        }
      }
    }
  })

  it('searches the authorized metadata and keeps its original occurrence positions', () => {
    const detail = {
      canReorder: false,
      entries: [...rows, rows[0]],
      tracks: { [first]: makeTrack(first, 'Ａudio'), [second]: makeTrack(second, 'Different song') },
      revision: 'fixture',
    }
    expect(jellyfinPlaylistMatches(detail, '  audio ')).toEqual([0, 4])
    expect(jellyfinPlaylistMatches(detail, 'FIXTURE artist')).toEqual([0, 3, 4])
    expect(jellyfinPlaylistMatches(detail, '')).toEqual([0, 1, 2, 3, 4])
  })
})
