import { component$, useContext, useVisibleTask$, useSignal } from '@builder.io/qwik'
import { Link, useLocation, type DocumentHead } from '@builder.io/qwik-city'

import { LibraryScopeNotice } from '~/components/library/LibraryScopeNotice'
import { Crates } from '~/components/listen/Crates'
import { Radio, Rewind } from '~/components/listen/Stations'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { StoreContext } from '~/routes/layout'
import { musicScope } from '~/services/music-sources'

import '~/components/listen/listen.css'

const modes = ['crates', 'radio', 'rewind'] as const

export default component$(() => {
  const location = useLocation()
  const store = useContext(StoreContext)
  const mode = useSignal<(typeof modes)[number]>()
  useVisibleTask$(
    ({ track }) => {
      const hash = track(() => location.url.hash)
      // The static shell has no fragment until Qwik City resolves the initial URL.
      const view = (mode.value === undefined ? window.location.hash : hash).slice(1)
      mode.value = modes.find((item) => item === view) ?? 'crates'
    },
    { strategy: 'document-ready' }
  )
  return (
    <section class="desktop-page listen" tabIndex={-1} aria-labelledby="listen-heading">
      <PageToolbar title="Listen" id="listen-heading">
        <nav class="listen-modes" aria-label="Listen views">
          {modes.map((item) => (
            <Link
              key={item}
              href={item === 'crates' ? '/' : `/#${item}`}
              aria-current={mode.value === item ? 'page' : undefined}
            >
              <NavigationIcon name={item} />
              {item[0].toUpperCase() + item.slice(1)}
            </Link>
          ))}
        </nav>
      </PageToolbar>
      <LibraryScopeNotice />
      {mode.value === 'crates' && <Crates />}
      {mode.value === 'radio' && <Radio />}
      {mode.value === 'rewind' && <Rewind key={JSON.stringify(musicScope(store.musicSources))} />}
    </section>
  )
})

export const head: DocumentHead = { title: 'Listen · Jukebox' }
