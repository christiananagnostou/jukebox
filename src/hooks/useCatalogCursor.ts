import { $, useComputed$, useContext, useVisibleTask$, useSignal, type QRL, type Signal } from '@builder.io/qwik'

import { StoreContext } from '~/routes/layout'
import { keyboardTargetOwnsKey } from '~/services/search-shortcut'

interface Selection {
  scope: string
  index: number
}

function currentIndex(selection: Selection | undefined, scope: string, total: number) {
  return selection?.scope === scope && selection.index < total ? selection.index : undefined
}

export function useCatalogCursor(
  total: Signal<number>,
  scope: Signal<string>,
  activate: QRL<(index: number) => void>,
  load: QRL<(start: number, end: number) => void>,
  enqueue?: QRL<(index: number) => void>
) {
  const store = useContext(StoreContext)
  const selection = useSignal<Selection>()
  const cursor = useComputed$(() => currentIndex(selection.value, scope.value, total.value))
  const select = $((index: number) => {
    selection.value = { index, scope: scope.value }
  })

  useVisibleTask$(
    ({ cleanup }) => {
      if (typeof window === 'undefined') return
      // Consecutive key events can precede Qwik recomputing the rendered cursor.
      const indexNow = () => currentIndex(selection.value, scope.value, total.value) ?? 0
      const onKey = async (key: KeyboardEvent) => {
        if (
          key.defaultPrevented ||
          key.isComposing ||
          key.altKey ||
          key.ctrlKey ||
          key.metaKey ||
          store.showKeyShortcuts ||
          !total.value ||
          keyboardTargetOwnsKey(key)
        )
          return
        const index = indexNow()
        if (key.key === 'Enter' || (key.key === 'q' && enqueue)) {
          key.preventDefault()
          const selectedScope = scope.value
          await load(index, index)
          if (scope.value !== selectedScope || index !== indexNow()) return
          if (key.key === 'Enter') await activate(index)
          else await enqueue?.(index)
          return
        }
        let target: number
        switch (key.key) {
          case 'j':
            target = (index + 1) % total.value
            break
          case 'k':
            target = (index + total.value - 1) % total.value
            break
          case 'g':
            target = 0
            break
          case 'G':
            target = total.value - 1
            break
          default:
            return
        }
        key.preventDefault()
        selection.value = { index: target, scope: scope.value }
        await load(target, target)
      }
      window.addEventListener('keydown', onKey)
      cleanup(() => window.removeEventListener('keydown', onKey))
    },
    { strategy: 'document-ready' }
  )

  return { cursor, select }
}
