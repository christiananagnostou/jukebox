import { component$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import { CatalogArtists } from '~/components/library/CatalogArtists'
import { useBrowseHistory } from '~/hooks/useBrowseHistory'

export default component$(() => {
  const root = useBrowseHistory('/artists/')
  return (
    <section class="desktop-page" ref={root}>
      <CatalogArtists />
    </section>
  )
})

export const head: DocumentHead = {
  title: 'Artists · Jukebox',
  meta: [{ name: 'description', content: 'Browse and search the artists in your music library.' }],
}
