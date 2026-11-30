import { createContextId, type NoSerialize, type Signal } from '@builder.io/qwik'

import type { JellyfinPageCache } from './browse'
import type { JellyfinItem, JellyfinLibrary } from './model'

export interface JellyfinWorkspaceState {
  connection: {
    checked: boolean
    connected: boolean
    library: string
    roots: JellyfinLibrary[]
    tab: JellyfinItem['kind']
    scroll: Record<string, number>
  }
  pages: Signal<NoSerialize<JellyfinPageCache>>
}

export const JellyfinWorkspaceContext = createContextId<JellyfinWorkspaceState>('jukebox.jellyfin-workspace')
