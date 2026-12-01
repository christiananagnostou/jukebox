import { component$, useComputed$, useContext } from '@builder.io/qwik'

import { LibraryScopeNotice } from '~/components/library/LibraryScopeNotice'
import { SourceAlbumGrid } from '~/components/library/SourceAlbumGrid'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useBrowseHistory } from '~/hooks/useBrowseHistory'
import { StoreContext } from '~/routes/layout'
import { resolveMusicScope } from '~/services/music-sources'

export default component$(() => {
  const root = useBrowseHistory('/albums/')
  const store = useContext(StoreContext)
  const sources = useComputed$(() => resolveMusicScope(store.musicSources).sources)
  const grouped = useComputed$(() => sources.value.length > 1)

  return (
    <section class="desktop-page" ref={root}>
      <PageToolbar title="Albums" />
      <LibraryScopeNotice />
      <div class={grouped.value ? 'source-browse-sections' : 'source-browse-full'}>
        {sources.value.map((source) => (
          <SourceAlbumGrid source={source} preview={grouped.value} key={source.id} />
        ))}
      </div>
    </section>
  )
})
