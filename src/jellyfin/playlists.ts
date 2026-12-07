import {
  jellyfinError,
  jellyfinSong,
  type JellyfinPlaylistDetail,
  type JellyfinPlaylistEntry,
  type JellyfinItem,
} from './model'

export function playlistReadError(error: unknown, action: string): string {
  return error && typeof error === 'object' && 'code' in error && error.code === 'unavailable'
    ? `Jellyfin couldn’t ${action}.`
    : jellyfinError(error)
}

export function jellyfinPlaylistPlayback(
  playlist: { entries: JellyfinPlaylistEntry[]; tracks: Record<string, JellyfinItem> },
  position = playlist.entries.findIndex((entry) => entry.state === 'playable')
) {
  const selected = playlist.entries[position]
  const song = selected?.state === 'playable' ? playlist.tracks[selected.trackId] : undefined
  if (!song) return
  const trackIds: string[] = []
  const entryIds: string[] = []
  let index = 0
  playlist.entries.forEach((entry, offset) => {
    if (entry.state !== 'playable') return
    if (position === offset) index = trackIds.length
    trackIds.push(entry.trackId)
    entryIds.push(String(offset))
  })
  return { song: jellyfinSong(song), index, trackIds, entryIds }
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

export function jellyfinPlaylistMatches(
  detail: Pick<JellyfinPlaylistDetail, 'entries' | 'tracks'>,
  q: string
): number[] {
  if (!q.trim()) return detail.entries.map((_, index) => index)
  const terms = q
    .normalize('NFKC')
    .split(/\s+/u)
    .flatMap((part) => {
      const words = searchWords(part)
      const endsInWord = /[\p{L}\p{N}\p{M}]$/u.test(part.replace(/^"+|"+$/gu, ''))
      return words.map((word, index) => ({ word, prefix: endsInWord || index < words.length - 1 }))
    })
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
      found = terms.every((term) =>
        words.some((word) => (term.prefix ? word.startsWith(term.word) : word === term.word))
      )
      matches.set(trackId, found)
    }
    if (found) positions.push(index)
  })
  return positions
}
