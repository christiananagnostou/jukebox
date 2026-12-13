import { component$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import { CollectionRoute } from '~/components/library/CollectionRoute'

export default component$(() => <CollectionRoute kind="artist" />)

export const head: DocumentHead = {
  title: 'Artist · Jukebox',
  meta: [{ name: 'description', content: 'Browse and play an artist from your Jukebox library.' }],
}
