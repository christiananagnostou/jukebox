import { component$, useComputed$, useContext, useSignal } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { jellyfinHealth } from '~/services/jellyfin'
import { connectionWarning } from '~/services/jellyfin-health'
import { availableMusicSources, musicScope, resolveMusicScope, setMusicSourceChecked } from '~/services/music-sources'

import { SidebarChevron } from './Shared/SidebarChevron'
import { NavigationIcon } from './svg/NavigationIcon'
import { WarningIcon } from './svg/WarningIcon'

export const MusicSourcePicker = component$(() => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const disclosure = useSignal<HTMLDetailsElement>()
  const trigger = useSignal<HTMLElement>()
  const scope = useComputed$(() => musicScope(store.musicSources))
  const available = useComputed$(() => availableMusicSources(store.musicSources))
  const active = useComputed$(() => resolveMusicScope(store.musicSources))
  const label = useComputed$(() =>
    scope.value.kind === 'all'
      ? 'All sources'
      : scope.value.sourceIds.length === 1
        ? active.value.sources[0]?.label || 'Jellyfin library'
        : `${scope.value.sourceIds.length} sources`
  )

  const warning = useComputed$(
    () =>
      connectionWarning(store.jellyfinHealth) ||
      (store.musicSources.jellyfin.state === 'unavailable' ? 'Check Jellyfin connection' : '')
  )

  return (
    <div class="nav-source-group" data-warning={warning.value ? 'true' : undefined}>
      <details
        class="sidebar-disclosure nav-source-picker"
        ref={disclosure}
        onToggle$={(_, element) => {
          if (element.open) void jellyfinHealth.check(true)
        }}
        stoppropagation:keydown
        onKeyDown$={(event) => {
          if (event.key === 'Escape' && disclosure.value?.open) {
            disclosure.value.open = false
            trigger.value?.focus()
          }
        }}
      >
        <summary class="sidebar-disclosure-summary" ref={trigger} aria-label={`Sources, ${label.value}`}>
          <span class="truncate">{label.value}</span>
          <SidebarChevron />
        </summary>
        <div class="nav-source-options-panel">
          <button
            type="button"
            class="nav-source-row nav-source-all"
            aria-pressed={scope.value.kind === 'all'}
            onClick$={async () => {
              await actions.selectMusicScope({ kind: 'all' })
              if (disclosure.value) disclosure.value.open = false
              trigger.value?.focus()
            }}
          >
            <NavigationIcon name="album" />
            <span>All sources</span>
          </button>
          <fieldset class="nav-source-options">
            <legend class="sr-only">Select specific sources</legend>
            {available.value.map((source) => {
              const selected = scope.value.kind === 'selected' && scope.value.sourceIds.includes(source.id)
              return (
                <label class="nav-source-row" key={source.id} title={source.label}>
                  <input
                    class="nav-source-checkbox"
                    type="checkbox"
                    checked={selected}
                    disabled={selected && scope.value.kind === 'selected' && scope.value.sourceIds.length === 1}
                    onChange$={(_, input) => {
                      const next = setMusicSourceChecked(scope.value, source.id, input.checked)
                      if (next.kind === 'selected' && next.sourceIds.length === 1 && next.sourceIds[0] === source.id)
                        trigger.value?.focus()
                      return actions.selectMusicScope(next)
                    }}
                  />
                  <NavigationIcon name={source.kind === 'jellyfin' ? 'jellyfin' : 'folder'} />
                  <span class="truncate">{source.label}</span>
                </label>
              )
            })}
          </fieldset>
          {warning.value ? (
            <div class="nav-source-status">
              <Link
                href="/settings/library/#jellyfin-heading"
                onClick$={() => {
                  if (disclosure.value) disclosure.value.open = false
                }}
              >
                {warning.value}
              </Link>
            </div>
          ) : (
            (store.musicSources.jellyfin.state !== 'ready' || active.value.unavailableIds.length > 0) && (
              <div class="nav-source-status">
                {store.musicSources.jellyfin.state === 'checking' ? (
                  <span role="status">Checking Jellyfin</span>
                ) : (
                  <Link
                    href="/settings/library/#jellyfin-heading"
                    onClick$={() => {
                      if (disclosure.value) disclosure.value.open = false
                    }}
                  >
                    {active.value.unavailableIds.length ? 'Reconnect Jellyfin' : 'Connect Jellyfin'}
                  </Link>
                )}
              </div>
            )
          )}
        </div>
      </details>
      {warning.value && (
        <Link
          href="/settings/library/#jellyfin-heading"
          class="source-warning-link"
          title={warning.value}
          aria-label={`${warning.value}. Open Jellyfin settings`}
          onClick$={() => {
            if (disclosure.value) disclosure.value.open = false
          }}
        >
          <WarningIcon />
        </Link>
      )}
    </div>
  )
})
