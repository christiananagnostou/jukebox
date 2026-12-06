import { component$, useComputed$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'
import { Link, useLocation } from '@builder.io/qwik-city'

import { StoreContext } from '~/routes/layout'
import { isNavigationRouteActive, NAVIGATION_COMMANDS, type NavigationCommand } from '~/services/app-commands'
import { bindNavigationHistory } from '~/services/navigation-history'

import { MusicSourcePicker } from './MusicSourcePicker'
import { ShortcutsModal } from './Shared/ShortcutsModal'
import { NavigationIcon } from './svg/NavigationIcon'

const commandsFor = (group: NavigationCommand['group']) =>
  NAVIGATION_COMMANDS.filter((command) => command.group === group)

const primaryCommands = commandsFor('primary')
const libraryCommands = commandsFor('library')
const toolCommands = commandsFor('tools')
const utilityCommands = commandsFor('utility')

const NavigationLink = component$((props: { command: NavigationCommand; pathname: string }) => {
  const active = useComputed$(() =>
    props.command.href ? isNavigationRouteActive(props.pathname, props.command.href) : false
  )
  if (!props.command.href) return null

  return (
    <Link
      href={props.command.href}
      class="nav-index-link"
      data-active={active.value ? 'true' : 'false'}
      aria-current={active.value ? 'page' : undefined}
      title={props.command.label}
    >
      <span class="nav-index-marker" aria-hidden="true" />
      <span class="nav-index-icon">
        <NavigationIcon name={props.command.icon} />
      </span>
      <span class="min-w-0 flex-1 truncate">{props.command.label}</span>
    </Link>
  )
})

export default component$(() => {
  const store = useContext(StoreContext)
  const location = useLocation()
  const historyControls = useSignal({ back: false, forward: false })
  useVisibleTask$(
    ({ cleanup }) => {
      cleanup(
        bindNavigationHistory(window, (state) => {
          historyControls.value = state
        })
      )
    },
    { strategy: 'document-ready' }
  )
  const pathname = useComputed$(() => location.url.pathname)
  const libraryStatus = useComputed$(() => {
    const busy = store.sync.status === 'scanning' || store.sync.status === 'importing'
    return {
      busy,
      label: busy
        ? store.sync.message || (store.sync.status === 'scanning' ? 'Scanning library' : 'Importing music')
        : 'Library needs attention',
      needsAttention: store.sync.status === 'error' || Boolean(store.bootstrap.libraryError),
    }
  })

  return (
    <>
      <nav class="app-navigation" aria-label="Primary navigation">
        <div class="nav-history" role="group" aria-label="Navigation history">
          {(['back', 'forward'] as const).map((direction) => (
            <button
              key={direction}
              type="button"
              disabled={!historyControls.value[direction]}
              aria-label={direction === 'back' ? 'Back' : 'Forward'}
              title={direction === 'back' ? 'Back' : 'Forward'}
              onClick$={() => window.history[direction]()}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                aria-hidden="true"
              >
                <path
                  d={direction === 'back' ? 'M10 3.5 5.5 8l4.5 4.5' : 'M6 3.5 10.5 8 6 12.5'}
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </button>
          ))}
        </div>
        <header class="nav-index-header">
          <img class="nav-index-brand-mark" src="/jukebox-icon.png" width="32" height="32" alt="" />
          <div class="min-w-0 flex-1">
            <strong class="block truncate text-[13px] font-semibold tracking-wide text-slate-100">Jukebox</strong>
            <MusicSourcePicker />
          </div>
        </header>

        <div class="nav-index-scroll">
          <div class="nav-index-primary">
            {primaryCommands.map((command) => (
              <NavigationLink command={command} pathname={pathname.value} key={command.id} />
            ))}
          </div>

          <section aria-labelledby="library-navigation-heading">
            <h2 id="library-navigation-heading" class="nav-index-heading">
              Library
            </h2>
            {libraryCommands.map((command) => (
              <NavigationLink command={command} pathname={pathname.value} key={command.id} />
            ))}
          </section>

          <section class="mt-4" aria-labelledby="tools-navigation-heading">
            <h2 id="tools-navigation-heading" class="nav-index-heading">
              Tools
            </h2>
            {toolCommands.map((command) => (
              <NavigationLink command={command} pathname={pathname.value} key={command.id} />
            ))}
          </section>
        </div>

        <footer class="nav-index-footer">
          {(libraryStatus.value.busy || libraryStatus.value.needsAttention) && (
            <Link
              class="nav-index-status"
              href="/settings/library/"
              title={`${libraryStatus.value.label}. Open Library settings.`}
            >
              <span
                class="nav-index-status-dot"
                data-state={libraryStatus.value.busy ? 'busy' : 'error'}
                aria-hidden="true"
              />
              <span class="min-w-0 flex-1 truncate">{libraryStatus.value.label}</span>
            </Link>
          )}

          {utilityCommands.map((command) =>
            command.href ? (
              <NavigationLink command={command} pathname={pathname.value} key={command.id} />
            ) : (
              <button
                class="nav-index-link"
                key={command.id}
                type="button"
                onClick$={() => (store.showKeyShortcuts = !store.showKeyShortcuts)}
                aria-expanded={store.showKeyShortcuts}
              >
                <span class="nav-index-marker" aria-hidden="true" />
                <span class="nav-index-icon">
                  <NavigationIcon name={command.icon} />
                </span>
                <span class="min-w-0 flex-1 truncate text-left">{command.label}</span>
              </button>
            )
          )}
        </footer>
      </nav>

      {store.showKeyShortcuts && <ShortcutsModal />}
    </>
  )
})
