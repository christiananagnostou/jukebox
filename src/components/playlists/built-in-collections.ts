import type { BuiltInCollectionKind } from '~/services/library-client'

export interface BuiltInCollectionDefinition {
  column?: 'history'
  description: string
  emptyMessage: string
  kind: BuiltInCollectionKind
  label: string
}

export const BUILT_IN_COLLECTIONS: readonly BuiltInCollectionDefinition[] = [
  {
    description: 'Favorites you’ve marked in Jukebox.',
    emptyMessage: 'Use the star in Now Playing to add a favorite.',
    kind: 'favorites',
    label: 'Favorites',
  },
  {
    column: 'history',
    description: 'Your latest plays in Jukebox.',
    emptyMessage: 'Play a track to start building your listening history.',
    kind: 'recently_played',
    label: 'Recently Played',
  },
  {
    column: 'history',
    description: 'Tracks ranked by completed plays in Jukebox.',
    emptyMessage: 'Completed plays will appear here.',
    kind: 'most_played',
    label: 'Most Played',
  },
  {
    description: 'Tracks on this device without an entry in your retained Jukebox history.',
    emptyMessage: 'No unplayed tracks in your local library.',
    kind: 'never_played',
    label: 'Never Played',
  },
]

export function builtInCollectionDefinition(kind: BuiltInCollectionKind): BuiltInCollectionDefinition {
  return BUILT_IN_COLLECTIONS.find((collection) => collection.kind === kind) || BUILT_IN_COLLECTIONS[0]
}

export function formatLastPlayed(value?: string | null): string {
  if (!value) return '—'
  const timestamp = value.replace('T', ' ').replace('Z', '')
  return `${timestamp.slice(0, 16)} UTC`
}
