import { component$, Slot, useContextProvider, useStore } from '@builder.io/qwik'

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
  useContextProvider(JellyfinWorkspaceContext, { connection })
  return <Slot />
})
