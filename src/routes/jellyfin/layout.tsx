import { component$, Slot, useContextProvider, useSignal, useStore, type NoSerialize } from '@builder.io/qwik'

import type { JellyfinPageCache } from '~/jellyfin/browse'
import { JellyfinWorkspaceContext, type JellyfinWorkspaceState } from '~/jellyfin/workspace'

export default component$(() => {
  const connection = useStore<JellyfinWorkspaceState['connection']>({
    checked: false,
    connected: false,
    library: '',
    roots: [],
    tab: 'albums',
    scroll: {},
  })
  const pages = useSignal<NoSerialize<JellyfinPageCache>>()
  useContextProvider(JellyfinWorkspaceContext, { connection, pages })
  return <Slot />
})
