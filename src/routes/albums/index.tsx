import { component$ } from '@builder.io/qwik'

import { CatalogAlbums } from '~/components/library/CatalogAlbums'
import { useBrowseHistory } from '~/hooks/useBrowseHistory'

export default component$(() => {
  const root = useBrowseHistory('/albums/')

  return (
    <section class="desktop-page" ref={root}>
      <CatalogAlbums />
    </section>
  )
})
