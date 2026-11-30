import { component$ } from '@builder.io/qwik'
import type { DocumentHead } from '@builder.io/qwik-city'

import JellyfinWorkspace from '~/jellyfin/JellyfinWorkspace'

export default component$(() => <JellyfinWorkspace collectionKind="artist" />)

export const head: DocumentHead = { title: 'Jellyfin Artist · Jukebox' }
