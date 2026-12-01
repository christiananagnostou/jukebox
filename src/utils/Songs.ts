export interface UpcomingSongSelection<Item> {
  contextIndex: number
  song: Item
}

export function getUpcomingSongSelections<Item>(
  songs: readonly Item[],
  currentIndex: number | null,
  limit = 5
): UpcomingSongSelection<Item>[] {
  if (!songs.length || limit <= 0) return []

  const normalizedIndex = currentIndex === null ? null : ((currentIndex % songs.length) + songs.length) % songs.length
  const start = normalizedIndex === null ? 0 : (normalizedIndex + 1) % songs.length
  const count = Math.min(limit, normalizedIndex === null ? songs.length : songs.length - 1)
  return Array.from({ length: count }, (_, offset) => {
    const contextIndex = (start + offset) % songs.length
    return { contextIndex, song: songs[contextIndex] }
  })
}
