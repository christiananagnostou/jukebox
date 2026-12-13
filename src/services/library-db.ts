import type { Song, Store } from '~/App'
import { invoke } from '~/services/native-command'

import { playbackTrackOccurrences } from './playback-view'

export async function upsertSongs(songs: Song[]): Promise<void> {
  if (!songs.length) return
  await invoke('upsert_songs', { songs })
}

export async function rateLocalSong(
  store: Pick<Store, 'playback' | 'pendingRatings' | 'libraryCatalog'>,
  song: Song,
  rating: Song['favorRating']
) {
  const id = song.id
  if (store.pendingRatings[id] !== undefined) return
  store.pendingRatings[id] = rating
  try {
    await updateFavoriteRating(id, rating)
    song.favorRating = rating
    for (const track of playbackTrackOccurrences(store.playback, id)) track.favorRating = rating
    store.libraryCatalog.refreshKey += 1
  } finally {
    delete store.pendingRatings[id]
  }
}

export async function updateFavoriteRating(id: string, rating: Song['favorRating']): Promise<void> {
  await invoke('update_favorite_rating', { id, rating })
}

export async function deleteSongs(ids: string[]): Promise<void> {
  if (!ids.length) return
  await invoke('delete_songs', { ids })
}

export async function clearLibrarySongs(): Promise<void> {
  await invoke('clear_library_songs')
}
