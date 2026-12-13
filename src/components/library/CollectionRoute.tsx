import { component$ } from '@builder.io/qwik'
import { Link, useLocation } from '@builder.io/qwik-city'

import FocusedCollectionView from '~/components/library/FocusedCollectionView'
import { GroupedCollection } from '~/components/library/GroupedCollection'
import JellyfinWorkspace from '~/jellyfin/JellyfinWorkspace'
import {
  libraryDestinationParameters,
  parseGroupDestination,
  parseJellyfinDestination,
  parseLibraryDestination,
} from '~/services/library-destination'

export const CollectionRoute = component$<{ kind: 'album' | 'artist' }>(({ kind }) => {
  const location = useLocation()
  const group = parseGroupDestination(location.url, kind)
  if (group) return <GroupedCollection key={group.group} destination={group} />
  if (parseJellyfinDestination(location.url, kind)) return <JellyfinWorkspace collectionKind={kind} />
  const destination = parseLibraryDestination(libraryDestinationParameters(location.url), kind)

  if (!destination) {
    return (
      <section class="focused-collection-invalid">
        <h1>{kind === 'album' ? 'Album' : 'Artist'} not found</h1>
        <p>This {kind} link is incomplete or no longer valid.</p>
        <Link href={`/${kind}s/`}>Browse {kind}s</Link>
      </section>
    )
  }

  return <FocusedCollectionView destination={destination} />
})
