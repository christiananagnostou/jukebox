import { component$, useSignal, useVisibleTask$ } from '@builder.io/qwik'

export default component$(({ text }: { text: string }) => {
  const visible = useSignal(false)
  useVisibleTask$(
    ({ cleanup }) => {
      const timer = setTimeout(() => {
        visible.value = true
      }, 350)
      cleanup(() => clearTimeout(timer))
    },
    { strategy: 'document-ready' }
  )
  return visible.value ? (
    <p class="playlist-index-message" role="status">
      {text}
    </p>
  ) : null
})
