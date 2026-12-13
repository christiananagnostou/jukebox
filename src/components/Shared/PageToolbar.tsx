import { component$, Slot, useSignal, useVisibleTask$ } from '@builder.io/qwik'

const plurals = {
  song: 'songs',
  album: 'albums',
  artist: 'artists',
  playlist: 'playlists',
  entry: 'entries',
  match: 'matches',
} as const

interface ToolbarProps {
  title: string
  id?: string
  secondary?: boolean
  items?: { count: number; unit: keyof typeof plurals }
}

/** Fixed panel chrome. The page below owns scrolling; menus may extend outside this bar. */
export const PageToolbar = component$((props: ToolbarProps) => {
  return (
    <header class="page-toolbar" aria-label={`${props.title} tools`} stoppropagation:keydown>
      {props.secondary ? (
        <h2 id={props.id} title={props.title}>
          {props.title}
        </h2>
      ) : (
        <h1 id={props.id} title={props.title}>
          {props.title}
        </h1>
      )}
      <div class="page-toolbar-actions">
        <Slot />
        {props.items && (
          <span class="page-toolbar-count" aria-live="polite" aria-atomic="true">
            {props.items.count.toLocaleString()}{' '}
            {props.items.count === 1 ? props.items.unit : plurals[props.items.unit]}
          </span>
        )}
      </div>
    </header>
  )
})

export const ToolbarMenu = component$(() => {
  const menu = useSignal<HTMLDetailsElement>()
  useVisibleTask$(({ cleanup }) => {
    const element = menu.value!
    const outside = (event: PointerEvent) => {
      if (!element.contains(event.target as Node)) element.open = false
    }
    const sync = () => {
      if (element.open) element.ownerDocument.addEventListener('pointerdown', outside, true)
      else element.ownerDocument.removeEventListener('pointerdown', outside, true)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !element.open) return
      element.open = false
      element.querySelector('summary')?.focus()
    }
    element.addEventListener('toggle', sync)
    element.addEventListener('keydown', escape)
    sync()
    cleanup(() => {
      element.ownerDocument.removeEventListener('pointerdown', outside, true)
      element.removeEventListener('toggle', sync)
      element.removeEventListener('keydown', escape)
    })
  })
  return (
    <details ref={menu} class="page-toolbar-menu">
      <summary>Actions</summary>
      <div class="page-toolbar-menu-options">
        <Slot />
      </div>
    </details>
  )
})
