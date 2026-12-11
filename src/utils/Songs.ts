import type { PlaybackSnapshot } from '~/services/playback-client'

const PREVIEW_LENGTH = 10

// Keep the original context indices so duplicate tracks remain independently selectable.
export function upcomingContextIndices({ context, repeatMode }: Pick<PlaybackSnapshot, 'context' | 'repeatMode'>) {
  const { order, cursor } = context
  const start = cursor == null ? 0 : cursor + 1
  const next = order.slice(start, start + PREVIEW_LENGTH)
  if (repeatMode === 'all' && cursor != null && next.length < PREVIEW_LENGTH) {
    next.push(...order.slice(0, Math.min(cursor, PREVIEW_LENGTH - next.length)))
  }
  return next
}
