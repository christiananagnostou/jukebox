import { useId, useSignal, useVisibleTask$ } from '@builder.io/qwik'

export function useControlPopover(align: 'left' | 'right') {
  const id = useId()
  const trigger = useSignal<HTMLButtonElement>()
  const editor = useSignal<HTMLDivElement>()
  useVisibleTask$(
    ({ cleanup }) => {
      const control = trigger.value
      const panel = editor.value
      const view = panel?.ownerDocument.defaultView
      if (!control || !panel || !view) return
      const position = (event?: Event) => {
        if (event?.type === 'scroll' && event.target instanceof Element && !event.target.contains(control)) return
        const bounds = control.getBoundingClientRect()
        const gap = 4
        const below = view.innerHeight - bounds.bottom - gap
        const above = bounds.top - gap
        const openAbove = align === 'left' ? above > 160 || above > below : below < Math.min(400, above)
        if (align === 'left') panel.style.left = Math.max(gap, bounds.left) + 'px'
        else panel.style.right = Math.max(gap, view.innerWidth - bounds.right) + 'px'
        panel.style.top = openAbove ? 'auto' : bounds.bottom + gap + 'px'
        panel.style.bottom = openAbove ? view.innerHeight - bounds.top + gap + 'px' : 'auto'
        panel.style.maxHeight = Math.max(0, (openAbove ? above : below) - gap) + 'px'
      }
      const escape = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        panel.hidePopover()
        control.focus({ preventScroll: true })
      }
      const detach = () => {
        view.removeEventListener('resize', position)
        view.removeEventListener('keydown', escape, true)
        panel.ownerDocument.removeEventListener('scroll', position, true)
      }
      const toggle = (event: ToggleEvent) => {
        if (event.newState !== 'open') return detach()
        position()
        view.addEventListener('resize', position)
        view.addEventListener('keydown', escape, true)
        panel.ownerDocument.addEventListener('scroll', position, true)
      }
      panel.addEventListener('beforetoggle', toggle)
      cleanup(() => {
        panel.removeEventListener('beforetoggle', toggle)
        detach()
      })
    },
    { strategy: 'document-ready' }
  )
  return { id, trigger, panel: editor }
}
