import { component$, useComputed$, useContext } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { SourceAlbumGrid } from '~/components/library/SourceAlbumGrid'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { resolveMusicScope } from '~/services/music-sources'

export default component$(() => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const scope = useComputed$(() => resolveMusicScope(store.musicSources))
  const grouped = useComputed$(() => scope.value.sources.length > 1)

  return (
    <section class="desktop-page">
      <PageToolbar title="Albums" />
      {!!scope.value.unavailableIds.length && (
        <div class="source-album-message">
          <p>A selected Jellyfin library is unavailable.</p>
          <Link class="page-utility-button" href="/settings/library/#jellyfin-heading">
            Jellyfin settings
          </Link>
          <button type="button" class="page-utility-button" onClick$={() => actions.selectMusicScope({ kind: 'all' })}>
            Browse all sources
          </button>
        </div>
      )}
      <div class={grouped.value ? 'source-album-sections' : 'source-album-grid'}>
        {scope.value.sources.map((source) => (
          <SourceAlbumGrid source={source} preview={grouped.value} key={source.id} />
        ))}
      </div>
    </section>
  )
})
