import { jellyfinSong, type JellyfinPlaylistDetail } from './model'

export function jellyfinPlaylistPlayback(detail: JellyfinPlaylistDetail, position?: number) {
  const trackIds: string[] = []
  let index = -1
  detail.entries.forEach((entry, offset) => {
    if (entry.state !== 'playable' || !detail.tracks[entry.trackId]) return
    if (position === offset || (position === undefined && index < 0)) index = trackIds.length
    trackIds.push(entry.trackId)
  })
  if (index < 0) return undefined
  return { song: jellyfinSong(detail.tracks[trackIds[index]]), index, trackIds }
}

export function jellyfinPlaylistMatches(detail: JellyfinPlaylistDetail, q: string): number[] {
  const term = q.trim().normalize('NFKC').toLowerCase()
  return detail.entries.flatMap((entry, index) => {
    if (!term) return [index]
    const track = entry.state === 'playable' ? detail.tracks[entry.trackId] : undefined
    return track &&
      [track.name, track.artist, track.album].some((field) => field.normalize('NFKC').toLowerCase().includes(term))
      ? [index]
      : []
  })
}
