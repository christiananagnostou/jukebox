import { component$, Slot, useSignal, useVisibleTask$ } from '@builder.io/qwik'

export default component$(({ text, delay = 350 }: { text: string; delay?: number }) => {
  const visible = useSignal(false)
  useVisibleTask$(
    ({ cleanup }) => {
      const timer = setTimeout(() => {
        visible.value = true
      }, delay)
      cleanup(() => clearTimeout(timer))
    },
    { strategy: 'document-ready' }
  )
  return visible.value ? (
    <p class="playlist-index-message" role="status">
      {text} <Slot />
    </p>
  ) : null
})
