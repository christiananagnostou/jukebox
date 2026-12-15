import { component$, useContext } from '@builder.io/qwik'
import { Link, type DocumentHead } from '@builder.io/qwik-city'

import { SettingsShell } from '~/components/settings/SettingsShell'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { connectionWarning } from '~/services/jellyfin-health'

import { StoreContext } from '../layout'

const destinations = [
  { icon: 'window', label: 'General', href: '/settings/general/', detail: 'Startup page and window behavior' },
  {
    icon: 'folder',
    label: 'Library',
    href: '/settings/library/',
    detail: 'Music folders, refresh and duplicate copies',
  },
  {
    icon: 'jellyfin',
    label: 'Jellyfin',
    href: '/settings/jellyfin/',
    detail: 'Server sign-in, mobile sharing and search index',
  },
  {
    icon: 'listen',
    label: 'Playback',
    href: '/settings/playback/',
    detail: 'Equalizer, volume, player size, shuffle and repeat',
  },
  { icon: 'import', label: 'Import music', href: '/import/', detail: 'Watch a folder or add individual audio files' },
  {
    icon: 'remote',
    label: 'Remote listening',
    href: '/remote/',
    detail: 'Connect a phone or another device with Tailscale',
  },
  {
    icon: 'privacy',
    label: 'Privacy & diagnostics',
    href: '/settings/privacy/',
    detail: 'Listening history and local troubleshooting logs',
  },
] as const

export default component$(() => {
  const store = useContext(StoreContext)
  const warnings: Record<string, string> = {
    jellyfin: connectionWarning(store.jellyfinHealth),
    folder: Object.keys(store.libraryCatalog.folderErrors).length ? 'A music folder needs attention' : '',
  }
  return (
    <SettingsShell title="Settings" overview>
      <nav class="settings-destinations" aria-label="Settings sections">
        {destinations.map(({ label, href, detail, icon }) => (
          <Link href={href} key={href} aria-label={label} aria-describedby={`detail-${icon}`}>
            <NavigationIcon name={icon} />
            <div>
              <strong>{label}</strong>
              <p id={`detail-${icon}`} data-warning={warnings[icon] ? true : undefined}>
                {warnings[icon] || detail}
              </p>
            </div>
            <NavigationIcon name="chevron" />
          </Link>
        ))}
      </nav>
    </SettingsShell>
  )
})

export const head: DocumentHead = {
  title: 'Settings · Jukebox',
  meta: [{ name: 'description', content: 'Configure Jukebox.' }],
}
