import { component$, useContext, useSignal, type QRL } from '@builder.io/qwik'

import { StoreContext } from '~/routes/layout'
import { jellyfinError, jellyfinRefreshCatalog } from '~/services/jellyfin'

export const RefreshMusic = component$<{ onReload$: QRL<() => Promise<void>> }>(({ onReload$ }) => {
  const store = useContext(StoreContext)
  const refreshing = useSignal(false)
  const message = useSignal('')

  return (
    <>
      <button
        type="button"
        disabled={refreshing.value}
        aria-busy={refreshing.value}
        onClick$={async () => {
          if (refreshing.value) return
          const generation = store.musicSources.jellyfin.generation
          const revision = store.jellyfinCatalogRefreshKey
          refreshing.value = true
          message.value = ''
          try {
            await jellyfinRefreshCatalog()
            if (store.musicSources.jellyfin.generation !== generation) return
            if (store.jellyfinCatalogRefreshKey === revision) await onReload$()
            message.value = 'Jellyfin music refreshed.'
          } catch (error) {
            if (store.musicSources.jellyfin.generation === generation) message.value = jellyfinError(error)
          } finally {
            refreshing.value = false
          }
        }}
      >
        {refreshing.value ? 'Refreshing…' : 'Refresh music'}
      </button>
      {message.value && (
        <span class="max-w-48 truncate text-xs text-[var(--app-text-muted)]" role="status" title={message.value}>
          {message.value}
        </span>
      )}
    </>
  )
})
