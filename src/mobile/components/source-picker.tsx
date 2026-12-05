import { component$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'

import { NavigationIcon } from '../../components/svg/NavigationIcon'
import {
  availableMusicSources,
  musicScope,
  resolveMusicScope,
  setMusicSourceChecked,
} from '../../services/music-sources'
import { MobileContext } from '../context'
import { Icon } from './primitives'

export const SourcesPicker = component$(() => {
  const { library, runtime } = useContext(MobileContext)
  const picker = useSignal<HTMLDetailsElement>()
  const trigger = useSignal<HTMLElement>()
  const sources = availableMusicSources(library.sources)
  const scope = musicScope(library.sources)
  const selected = resolveMusicScope(library.sources)
  const remote = library.sources.jellyfin
  const selectedCount = scope.kind === 'selected' ? scope.sourceIds.length : 0
  const label =
    scope.kind === 'all'
      ? 'All sources'
      : selectedCount > 1
        ? `${selectedCount} sources`
        : selected.sources[0]?.kind === 'local'
          ? 'On your computer'
          : selected.sources[0]?.label || 'Unavailable library'

  useVisibleTask$(({ cleanup }) => {
    if (typeof document === 'undefined') return
    const close = (event: PointerEvent) => {
      if (picker.value?.open && event.target instanceof Node && !picker.value.contains(event.target)) {
        picker.value.open = false
      }
    }
    document.addEventListener('pointerdown', close)
    cleanup(() => document.removeEventListener('pointerdown', close))
  })

  return (
    <details
      class="source-picker"
      ref={picker}
      onKeyDown$={(event) => {
        if (event.key === 'Escape' && picker.value?.open) {
          event.stopPropagation()
          picker.value.open = false
          trigger.value?.focus()
        }
      }}
    >
      <summary class="source-trigger" aria-label={`Sources, ${label}`} ref={trigger}>
        <span>{label}</span>
        <Icon name="down" />
      </summary>
      <div class="source-options">
        <button
          type="button"
          class="source-option"
          aria-pressed={scope.kind === 'all'}
          onClick$={() => {
            if (picker.value) picker.value.open = false
            trigger.value?.focus()
            return runtime.value?.library.selectScope({ kind: 'all' })
          }}
        >
          <Icon name="album" />
          All sources
        </button>
        <fieldset>
          <legend>Select specific sources</legend>
          {sources.map((source) => {
            const checked = scope.kind === 'selected' && scope.sourceIds.includes(source.id)
            return (
              <label class="source-option" key={source.id}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={checked && selectedCount === 1}
                  onChange$={(_, input) => {
                    const next = setMusicSourceChecked(musicScope(library.sources), source.id, input.checked)
                    if (next.kind === 'selected' && next.sourceIds.length === 1 && next.sourceIds[0] === source.id)
                      trigger.value?.focus()
                    return runtime.value?.library.selectScope(next)
                  }}
                />
                <NavigationIcon name={source.kind === 'local' ? 'folder' : 'jellyfin'} />
                <span>{source.kind === 'local' ? 'On your computer' : source.label}</span>
              </label>
            )
          })}
          {selected.unavailableIds.map((id) => (
            <label class="source-option" key={id}>
              <input
                type="checkbox"
                checked
                disabled={selectedCount === 1}
                onChange$={() => {
                  trigger.value?.focus()
                  return runtime.value?.library.selectScope(
                    setMusicSourceChecked(musicScope(library.sources), id, false)
                  )
                }}
              />
              <NavigationIcon name="jellyfin" />
              <span>Unavailable Jellyfin library</span>
            </label>
          ))}
        </fieldset>
        {remote.state === 'checking' ? (
          <p role="status">Checking Jellyfin…</p>
        ) : remote.state !== 'ready' || selected.unavailableIds.length ? (
          <div class="source-status">
            <p>
              {remote.state === 'unavailable'
                ? remote.message
                : 'Enable the library for mobile sharing in desktop Library settings.'}
            </p>
            <button type="button" class="quiet-action" onClick$={() => runtime.value?.library.discover()}>
              Retry
            </button>
          </div>
        ) : null}
      </div>
    </details>
  )
})
