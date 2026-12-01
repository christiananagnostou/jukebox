import { component$, useComputed$, useContext } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import { LocalSongs } from '~/components/library'
import { LibraryScopeNotice } from '~/components/library/LibraryScopeNotice'
import { SourceSongs } from '~/components/library/SourceSongs'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useBrowseHistory } from '~/hooks/useBrowseHistory'
import { StoreContext } from '~/routes/layout'
import { resolveMusicScope } from '~/services/music-sources'

export default component$(() => {
  const root = useBrowseHistory('/songs/')
  const store = useContext(StoreContext)
  const sources = useComputed$(() => resolveMusicScope(store.musicSources).sources)
  const grouped = useComputed$(() => sources.value.length > 1)
  return (
    <section class="desktop-page" ref={root}>
      {sources.value.length !== 1 && <PageToolbar title="Songs" />}
      <LibraryScopeNotice />
      <div class={grouped.value ? 'source-browse-sections' : 'source-browse-full'}>
        {sources.value.map((source) =>
          source.kind === 'local' ? (
            <LocalSongs key={source.id} preview={grouped.value} />
          ) : (
            <SourceSongs key={source.id} source={source} preview={grouped.value} />
          )
        )}
      </div>
    </section>
  )
})

export const head: DocumentHead = {
  title: 'Songs · Jukebox',
  meta: [{ name: 'description', content: 'Browse, search, sort, and play songs in Jukebox.' }],
}
