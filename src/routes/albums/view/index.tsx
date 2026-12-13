import { component$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import { CollectionRoute } from '~/components/library/CollectionRoute'

export default component$(() => <CollectionRoute kind="album" />)

export const head: DocumentHead = {
  title: 'Album · Jukebox',
  meta: [{ name: 'description', content: 'Browse and play an album from your Jukebox library.' }],
}
