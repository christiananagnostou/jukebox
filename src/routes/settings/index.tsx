import { component$, useContext, useStore } from '@builder.io/qwik'
import { Link, type DocumentHead } from '@builder.io/qwik-city'

import { SettingsShell } from '~/components/settings/SettingsShell'
import { Switch } from '~/components/Shared/Switch'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { savePreferences } from '~/services/bootstrap'
import { connectionWarning } from '~/services/jellyfin-health'
import { getErrorMessage } from '~/utils/Errors'

import { StoreContext } from '../layout'

const destinations = [
  {
    icon: 'folder',
    label: 'Library',
    href: '/settings/library/',
    detail: 'Music folders, refresh and duplicate copies',
  },
  {
    icon: 'jellyfin',
    label: 'Jellyfin',
    href: '/settings/library/#jellyfin-heading',
    detail: 'Server sign-in, mobile sharing and search index',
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
  const state = useStore({ busy: false, error: '' })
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
      <section class="settings-control-group" aria-labelledby="window-heading">
        <header class="settings-group-header">
          <div>
            <h2 id="window-heading">
              <NavigationIcon name="window" /> Quit when the window closes
            </h2>
            <p>Turn this off to keep music and remote listening running in the background.</p>
          </div>
          <Switch
            label="Quit when the window closes"
            checked={store.settings.closeOnX}
            disabled={!store.bootstrap.settingsReady}
            busy={state.busy}
            onToggle$={async () => {
              if (state.busy) return
              state.busy = true
              state.error = ''
              try {
                await savePreferences(store, { closeOnX: !store.settings.closeOnX })
              } catch (error) {
                state.error = getErrorMessage(error)
              } finally {
                state.busy = false
              }
            }}
          />
        </header>
        {(state.error || store.bootstrap.settingsWarning) && (
          <p class="settings-message" data-tone="error" role="alert">
            {state.error || store.bootstrap.settingsWarning}
          </p>
        )}
      </section>
    </SettingsShell>
  )
})

export const head: DocumentHead = {
  title: 'Settings · Jukebox',
  meta: [{ name: 'description', content: 'Configure Jukebox.' }],
}
