import { createContextId, useContext, useVisibleTask$, type QRL, type Signal } from '@builder.io/qwik'

type RefreshDetail = QRL<() => Promise<void>>
export const PlaylistRefreshContext = createContextId<Signal<RefreshDetail | undefined>>('playlist-detail-refresh')

export function usePlaylistRefresh(refresh: RefreshDetail) {
  const handler = useContext(PlaylistRefreshContext)
  useVisibleTask$(
    ({ cleanup }) => {
      handler.value = refresh
      cleanup(() => {
        if (handler.value === refresh) handler.value = undefined
      })
    },
    { strategy: 'document-ready' }
  )
}
