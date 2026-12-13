import { component$, Slot } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { PageToolbar } from '~/components/Shared/PageToolbar'
import { NavigationIcon } from '~/components/svg/NavigationIcon'

export const SettingsShell = component$<{ title: string; overview?: boolean }>((props) => (
  <section class="desktop-page settings-page" aria-labelledby="settings-heading">
    <PageToolbar title={props.title} id="settings-heading">
      <Slot name="actions" />
      {!props.overview && (
        <Link class="workspace-link" href="/settings/" aria-label="All settings" title="All settings">
          <NavigationIcon name="settings" />
          <span>All settings</span>
        </Link>
      )}
    </PageToolbar>
    <div class="workspace-page settings-workspace">
      <div class="settings-section-content">
        <Slot />
      </div>
    </div>
  </section>
))
