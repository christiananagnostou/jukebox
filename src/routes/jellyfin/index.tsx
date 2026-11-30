import { component$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import JellyfinWorkspace from '~/jellyfin/JellyfinWorkspace'

export default component$(() => <JellyfinWorkspace />)

export const head: DocumentHead = { title: 'Jellyfin · Jukebox' }
