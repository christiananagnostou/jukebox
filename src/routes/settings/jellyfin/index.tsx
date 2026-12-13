import { component$ } from '@builder.io/qwik'

import { JellyfinConnection } from '~/components/settings/JellyfinConnection'
import { SettingsShell } from '~/components/settings/SettingsShell'

export default component$(() => (
  <SettingsShell title="Jellyfin">
    <JellyfinConnection />
  </SettingsShell>
))

export const head = { title: 'Jellyfin · Jukebox' }
