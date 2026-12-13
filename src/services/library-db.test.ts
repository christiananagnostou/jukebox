import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Song } from '~/App'

const invokeMock = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))

import { rateLocalSong, clearLibrarySongs, deleteSongs, updateFavoriteRating, upsertSongs } from './library-db'
import { createPlaybackViewState, readyPlaybackTrack } from './playback-view'

const song = (id: string): Song => ({
  id,
  path: `/music/${id}.flac`,
  file: `${id}.flac`,
  title: id,
  album: 'Album',
  artist: 'Artist',
  genre: '',
  bpm: 0,
  compilation: 0,
  date: '',
  encoder: '',
  trackTotal: 1,
  trackNumber: 1,
  codec: 'flac',
  duration: '0:03:00.000',
  sampleRate: '44100',
  side: 1,
  startTime: 0,
  favorRating: 0,
  dateAdded: '2026-08-26T00:00:00.000Z',
  visualsPath: '',
})

describe('library mutation wrappers', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    invokeMock.mockResolvedValue(undefined)
  })

  it('sends one logical upsert to the native transaction boundary', async () => {
    const songs = [song('one'), song('two')]

    await upsertSongs(songs)

    expect(invokeMock).toHaveBeenCalledOnce()
    expect(invokeMock).toHaveBeenCalledWith('upsert_songs', { songs })
  })

  it('sends delete and clear operations to their native boundaries', async () => {
    await deleteSongs(['one', 'two'])
    await clearLibrarySongs()

    expect(invokeMock).toHaveBeenNthCalledWith(1, 'delete_songs', { ids: ['one', 'two'] })
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'clear_library_songs')
  })

  it('shares one optimistic rating across restored copies, rejects repeats and rolls back failed saves', async () => {
    const current = song('id')
    const row = song('id')
    const store = {
      pendingRatings: {},
      libraryCatalog: { folderErrors: {}, refreshKey: 0 },
      playback: {
        ...createPlaybackViewState(),
        current: readyPlaybackTrack(current),
        context: [readyPlaybackTrack(song('id')), readyPlaybackTrack(song('other'))],
      },
    }
    const write = rateLocalSong(store, row, 1)
    expect(store.pendingRatings).toEqual({ id: 1 })
    await Promise.all([write, rateLocalSong(store, current, 2)])
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(current.favorRating).toBe(1)
    expect(row.favorRating).toBe(1)
    expect(store.playback.context[0]).toMatchObject({ song: { favorRating: 1 } })
    expect(store.playback.context[1]).toMatchObject({ song: { favorRating: 0 } })
    invokeMock.mockRejectedValueOnce(new Error('save'))
    await expect(rateLocalSong(store, current, 2)).rejects.toThrow('save')
    expect(current.favorRating).toBe(1)
    expect(store.pendingRatings).toEqual({})
    expect(store.libraryCatalog.refreshKey).toBe(1)
  })

  it('sends favorite updates through a native validated command', async () => {
    await updateFavoriteRating('one', 2)

    expect(invokeMock).toHaveBeenCalledWith('update_favorite_rating', { id: 'one', rating: 2 })
  })

  it('does not invoke native commands for empty chunkable mutations', async () => {
    await upsertSongs([])
    await deleteSongs([])

    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('propagates native mutation failure to the caller', async () => {
    invokeMock.mockRejectedValueOnce(new Error('transaction rolled back'))

    await expect(upsertSongs([song('one')])).rejects.toThrow('transaction rolled back')
  })
})
