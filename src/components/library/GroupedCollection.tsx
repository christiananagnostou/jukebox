import { $, component$, useSignal } from '@builder.io/qwik'

import type { GroupCollection } from '~/services/catalog-groups'
import type { GroupDestination } from '~/services/library-destination'

import type { ArtistView } from './CollectionControls'
import { GroupedAlbums } from './GroupedAlbums'
import { CatalogSongs } from './index'

export const GroupedCollection = component$<{ destination: GroupDestination }>(({ destination }) => {
  const view = useSignal<ArtistView>('albums')
  const setView = $((kind: ArtistView) => (view.value = kind))
  const collection: GroupCollection =
    destination.kind === 'artist'
      ? { kind: 'artist', id: destination.group }
      : { kind: 'album', id: destination.group, copyId: destination.copyId }
  return collection.kind === 'artist' && view.value === 'albums' ? (
    <GroupedAlbums collection={collection} onView$={setView} />
  ) : (
    <CatalogSongs collection={collection} onView$={setView} />
  )
})
