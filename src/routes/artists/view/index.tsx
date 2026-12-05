import { component$ } from '@builder.io/qwik'
import { Link, type DocumentHead, useLocation } from '@builder.io/qwik-city'

import FocusedCollectionView from '~/components/library/FocusedCollectionView'
import { GroupedCollection } from '~/components/library/GroupedCollection'
import JellyfinWorkspace from '~/jellyfin/JellyfinWorkspace'
import {
  libraryDestinationParameters,
  parseGroupDestination,
  parseJellyfinDestination,
  parseLibraryDestination,
} from '~/services/library-destination'

export default component$(() => {
  const location = useLocation()
  const group = parseGroupDestination(location.url, 'artist')
  if (group) return <GroupedCollection key={group.group} destination={group} />
  if (parseJellyfinDestination(location.url, 'artist')) return <JellyfinWorkspace collectionKind="artist" />
  const destination = parseLibraryDestination(libraryDestinationParameters(location.url), 'artist')

  if (!destination) {
    return (
      <section class="focused-collection-invalid">
        <h1>Artist not found</h1>
        <p>This artist link is incomplete or no longer valid.</p>
        <Link href="/artists/">Browse artists</Link>
      </section>
    )
  }

  return <FocusedCollectionView destination={destination} />
})

export const head: DocumentHead = {
  title: 'Artist · Jukebox',
  meta: [{ name: 'description', content: 'Browse and play an artist from your Jukebox library.' }],
}
