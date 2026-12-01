import { $, useComputed$, useContext, useOnWindow, useSignal, type QRL, type Signal } from '@builder.io/qwik'

import { StoreContext } from '~/routes/layout'
import { keyboardTargetOwnsKey } from '~/services/search-shortcut'

export function useCatalogCursor(
  total: Signal<number>,
  scope: Signal<string>,
  activate: QRL<(index: number) => void>,
  load: QRL<(start: number, end: number) => void>,
  enqueue?: QRL<(index: number) => void>
) {
  const store = useContext(StoreContext)
  const selection = useSignal<{ index: number; scope: string }>()
  const cursor = useComputed$(() =>
    selection.value?.scope === scope.value && selection.value.index < total.value ? selection.value.index : undefined
  )
  const select = $((index: number) => {
    selection.value = { index, scope: scope.value }
  })

  useOnWindow(
    'keydown',
    $(async (event) => {
      const key = event as KeyboardEvent
      if (
        key.defaultPrevented ||
        key.altKey ||
        key.ctrlKey ||
        key.metaKey ||
        store.showKeyShortcuts ||
        !total.value ||
        keyboardTargetOwnsKey(key)
      )
        return
      const index = cursor.value ?? 0
      if (key.key === 'Enter' || (key.key === 'q' && enqueue)) {
        key.preventDefault()
        const selectedScope = scope.value
        await load(index, index)
        if (scope.value !== selectedScope || index !== (cursor.value ?? 0)) return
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
      await select(target)
      await load(target, target)
    })
  )

  return { cursor, select }
}
