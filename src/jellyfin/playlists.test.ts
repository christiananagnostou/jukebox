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
    const tracks: Record<string, JellyfinItem> = {
      [first]: makeTrack(first, 'First song'),
      [second]: makeTrack(second, 'Second song'),
    }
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
        const selected = entries[position]
        const visibleTracks = selected?.state === 'playable' ? { [selected.trackId]: tracks[selected.trackId] } : {}
        const playback = jellyfinPlaylistPlayback({ entries, tracks: visibleTracks }, position)
        const index = expected.findIndex((item) => item.position === position)
        if (index < 0) expect(playback).toBeUndefined()
        else {
          expect(playback?.index).toBe(index)
          expect(playback?.song.id).toBe(expected[index].entry.trackId)
          expect(playback?.trackIds).toEqual(expected.map(({ entry }) => entry.trackId))
          expect(playback?.entryIds).toEqual(expected.map(({ position }) => String(position)))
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

  it('matches word prefixes across fields and credits, with equivalent Latin accents and original offsets', () => {
    const track = {
      ...makeTrack(first, 'Ｂrésil—Été'),
      artist: 'Andreas Vollenweider',
      artists: [{ id: 'opaque-provider-id', name: 'Zoë' }],
      album: '東京',
    }
    const detail = { entries: [...rows, rows[0]], tracks: { [first]: track }, revision: 'fixture', canReorder: false }
    for (const q of ['andreas v', '東京  bres', 'e\u0301t\tZo', 'zo ＢＲÉ']) {
      expect(jellyfinPlaylistMatches(detail, q)).toEqual([0, 4])
    }
    for (const q of ['ollen', 'resil', '東京 absent', 'opaque', '???']) {
      expect(jellyfinPlaylistMatches(detail, q)).toEqual([])
    }
    expect(jellyfinPlaylistMatches(detail, '  ')).toEqual([0, 1, 2, 3, 4])
    expect(jellyfinPlaylistMatches(detail, 'bré—ANDR')).toEqual([0, 4])
    detail.tracks[first].name = '1000 Miles'
    expect(jellyfinPlaylistMatches(detail, '100%')).toEqual([])
    detail.tracks[first].name = '100% Love'
    expect(jellyfinPlaylistMatches(detail, '100%')).toEqual([0, 4])
  })

  it('reads metadata once per distinct track per query and observes edits on the next query', () => {
    let reads = 0
    let name = 'North Light'
    const track = {
      ...makeTrack(first, ''),
      get name() {
        reads++
        return name
      },
    }
    const detail = {
      entries: Array.from({ length: 10_000 }, () => rows[0]),
      tracks: { [first]: track },
      revision: 'fixture',
      canReorder: false,
    }
    expect(jellyfinPlaylistMatches(detail, 'nor')).toHaveLength(10_000)
    name = 'Morning'
    expect(jellyfinPlaylistMatches(detail, 'nor')).toEqual([])
    expect(reads).toBe(2)
  })
})
