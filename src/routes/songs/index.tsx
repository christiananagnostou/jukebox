import { component$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import { CatalogSongs } from '~/components/library'
import { useBrowseHistory } from '~/hooks/useBrowseHistory'

export default component$(() => {
  const root = useBrowseHistory('/songs/')
  return (
    <section class="desktop-page" ref={root}>
      <CatalogSongs />
    </section>
  )
})

export const head: DocumentHead = {
  title: 'Songs · Jukebox',
  meta: [{ name: 'description', content: 'Browse, search, sort, and play songs in Jukebox.' }],
}
