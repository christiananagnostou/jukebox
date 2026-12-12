import { component$, useComputed$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'
import { Link, useLocation, useNavigate } from '@builder.io/qwik-city'

import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { isNavigationRouteActive, NAVIGATION_COMMANDS, type NavigationCommand } from '~/services/app-commands'
import { bindNavigationHistory } from '~/services/navigation-history'
import { getErrorMessage } from '~/utils/Errors'

import { MusicSourcePicker } from './MusicSourcePicker'
import { ShortcutsModal } from './Shared/ShortcutsModal'
import { NavigationIcon } from './svg/NavigationIcon'
import { RefreshIcon } from './svg/RefreshIcon'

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
  const actions = useContext(StoreActionsContext)
  const navigate = useNavigate()
  const retrying = useSignal(false)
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
    const folders = Object.keys(store.libraryCatalog.folderErrors)
    const needsAttention = folders.length > 0 || store.sync.status === 'error' || Boolean(store.bootstrap.libraryError)
    const settingsWarning = Boolean(store.bootstrap.settingsWarning)
    return {
      busy: busy && !needsAttention,
      visible: busy || needsAttention || settingsWarning,
      label: needsAttention
        ? 'Library needs attention'
        : busy
          ? store.sync.message || (store.sync.status === 'scanning' ? 'Scanning library' : 'Importing music')
          : 'Settings need attention',
      href: needsAttention || busy ? '/settings/library/#music-folders-heading' : '/settings/general/',
      retryId: folders.length === 1 ? Number(folders[0]) : undefined,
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
              data-history-direction={direction}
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
        <div class="nav-index-scroll">
          <MusicSourcePicker />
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
          {libraryStatus.value.visible && (
            <div class="nav-library-status">
              <Link class="nav-index-status" href={libraryStatus.value.href} title={libraryStatus.value.label}>
                <span
                  class="nav-index-status-dot"
                  data-state={libraryStatus.value.busy ? 'busy' : 'error'}
                  aria-hidden="true"
                />
                <span class="min-w-0 flex-1 truncate">{libraryStatus.value.label}</span>
              </Link>
              {libraryStatus.value.retryId !== undefined && (
                <button
                  type="button"
                  class="sidebar-icon-action"
                  aria-label="Retry folder scan"
                  title="Retry folder scan"
                  disabled={retrying.value}
                  onClick$={async () => {
                    const id = libraryStatus.value.retryId
                    if (id === undefined || retrying.value) return
                    retrying.value = true
                    try {
                      await actions.refreshLibraryFolder(id)
                    } catch (error) {
                      store.libraryCatalog.folderErrors[id] = getErrorMessage(error)
                      await navigate('/settings/library/#music-folders-heading')
                    } finally {
                      retrying.value = false
                    }
                  }}
                >
                  <RefreshIcon />
                </button>
              )}
            </div>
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
