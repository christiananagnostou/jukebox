import { component$, useComputed$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { availableMusicSources, musicScope, resolveMusicScope, setMusicSourceChecked } from '~/services/music-sources'

import { NavigationIcon } from './svg/NavigationIcon'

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

  useVisibleTask$(({ cleanup }) => {
    const closeOutside = (event: PointerEvent) => {
      const element = disclosure.value
      if (element?.open && event.target instanceof Node && !element.contains(event.target)) element.open = false
    }
    document.addEventListener('pointerdown', closeOutside)
    cleanup(() => document.removeEventListener('pointerdown', closeOutside))
  })

  return (
    <details
      class="nav-source-picker"
      ref={disclosure}
      stoppropagation:keydown
      onKeyDown$={(event) => {
        if (event.key === 'Escape' && disclosure.value?.open) {
          disclosure.value.open = false
          trigger.value?.focus()
        }
      }}
    >
      <summary class="nav-source-trigger" ref={trigger} aria-label={`Sources, ${label.value}`}>
        <span class="truncate">{label.value}</span>
        <svg aria-hidden="true" viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor">
          <path d="m2.5 4.5 3.5 3.5 3.5-3.5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </summary>
      <div class="nav-source-popover">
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
        {(store.musicSources.jellyfin.state !== 'ready' || active.value.unavailableIds.length > 0) && (
          <div class="nav-source-status">
            {store.musicSources.jellyfin.state === 'checking' ? (
              <span role="status">Checking Jellyfin</span>
            ) : store.musicSources.jellyfin.state === 'unavailable' ? (
              <>
                <span>{store.musicSources.jellyfin.message}</span>
                <button type="button" onClick$={actions.refreshMusicSources}>
                  Retry
                </button>
              </>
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
        )}
      </div>
    </details>
  )
})
