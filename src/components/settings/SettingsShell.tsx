import { component$, Slot } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { PageToolbar } from '~/components/Shared/PageToolbar'
import { NavigationIcon } from '~/components/svg/NavigationIcon'

export const SettingsShell = component$<{ title: string; overview?: boolean }>((props) => (
  <section class="desktop-page settings-page" aria-labelledby="settings-heading">
    <PageToolbar title={props.title} id="settings-heading" />
    <div class="workspace-page settings-workspace">
      <div class="settings-section-content">
        {!props.overview && (
          <nav class="settings-return" aria-label="Settings navigation">
            <Link href="/settings/">
              <NavigationIcon name="chevron" />
              All settings
            </Link>
            <Slot name="actions" />
          </nav>
        )}
        <Slot />
      </div>
    </div>
  </section>
))
