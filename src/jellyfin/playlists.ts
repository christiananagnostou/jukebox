import { jellyfinSong, type JellyfinPlaylistDetail } from './model'

export function jellyfinPlaylistEntryKey(detail: JellyfinPlaylistDetail, position: number) {
  const entry = detail.entries[position]
  return (entry.state === 'playable' && entry.entryId) || detail.revision + ':' + position
}

export function jellyfinPlaylistPlayback(detail: JellyfinPlaylistDetail, position?: number) {
  const trackIds: string[] = []
  const entryIds: string[] = []
  let index = -1
  detail.entries.forEach((entry, offset) => {
    if (entry.state !== 'playable' || !detail.tracks[entry.trackId]) return
    if (position === offset || (position === undefined && index < 0)) index = trackIds.length
    trackIds.push(entry.trackId)
    entryIds.push(jellyfinPlaylistEntryKey(detail, offset))
  })
  if (index < 0) return undefined
  return { song: jellyfinSong(detail.tracks[trackIds[index]]), index, trackIds, entryIds }
}

function searchWords(text: string): string[] {
  // Fold Latin accents without discarding meaningful marks in other writing systems.
  return (
    text
      .normalize('NFKD')
      .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? []
  )
}

export function jellyfinPlaylistMatches(detail: JellyfinPlaylistDetail, q: string): number[] {
  if (!q.trim()) return detail.entries.map((_, index) => index)
  const terms = searchWords(q)
  if (!terms.length) return []
  const matches = new Map<string, boolean>()
  const positions: number[] = []
  detail.entries.forEach((entry, index) => {
    if (entry.state !== 'playable') return
    const { trackId } = entry
    let found = matches.get(trackId)
    if (found === undefined) {
      const track = detail.tracks[trackId]
      const words = track
        ? searchWords([track.name, track.album, track.artist, ...(track.artists ?? []).map((a) => a.name)].join(' '))
        : []
      found = terms.every((term) => words.some((word) => word.startsWith(term)))
      matches.set(trackId, found)
    }
    if (found) positions.push(index)
  })
  return positions
}
