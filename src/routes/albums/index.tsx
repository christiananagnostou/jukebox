import { component$ } from '@builder.io/qwik'

import { GroupedAlbums } from '~/components/library/GroupedAlbums'
import { useBrowseHistory } from '~/hooks/useBrowseHistory'

export default component$(() => {
  const root = useBrowseHistory('/albums/')

  return (
    <section class="desktop-page" ref={root}>
      <GroupedAlbums />
    </section>
  )
})
