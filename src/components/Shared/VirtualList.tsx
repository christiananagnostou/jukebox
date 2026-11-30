import {
  type Component,
  type QRL,
  type Signal,
  $,
  Slot,
  component$,
  useComputed$,
  useSignal,
  useTask$,
  useVisibleTask$,
} from '@builder.io/qwik'

import type { ListItemStyle } from '~/App'

type Props = {
  listWrapClass?: string
  numItems: number
  itemHeight: number
  renderItem: Component<{ index: number; style: ListItemStyle }>
  overscan?: number
  onRangeChange?: QRL<(startIndex: number, endIndex: number) => void>
  scrollToRow?: number
  viewportRef?: Signal<HTMLDivElement | undefined>
  initialScrollTop?: number
  onScrollPositionChange?: QRL<(scrollTop: number) => void>
}

export function computeVirtualRange(
  scrollTop: number,
  viewportHeight: number,
  itemHeight: number,
  numItems: number,
  overscan: number
): { endIndex: number; startIndex: number } {
  return {
    startIndex: Math.max(0, Math.floor(scrollTop / itemHeight) - overscan),
    endIndex: Math.min(numItems - 1, Math.floor((scrollTop + viewportHeight) / itemHeight) + overscan),
  }
}

export function scrollTopForVirtualRow(
  scrollTop: number,
  viewportHeight: number,
  itemHeight: number,
  targetRow: number,
  numItems: number
): number | undefined {
  if (targetRow < 0 || targetRow >= numItems || viewportHeight <= 0 || itemHeight <= 0) return undefined

  const visibleStart = Math.max(0, Math.floor(scrollTop / itemHeight))
  const visibleEnd = Math.min(numItems - 1, Math.ceil((scrollTop + viewportHeight) / itemHeight) - 1)

  if (targetRow < visibleStart) return targetRow * itemHeight
  if (targetRow > visibleEnd) return Math.max(0, targetRow * itemHeight - (viewportHeight - itemHeight))
  return undefined
}

export default component$((props: Props) => {
  const scrollTop = useSignal(0)
  const viewportHeight = useSignal(0)
  const ownScrollRef = useSignal<HTMLDivElement>()
  const scrollRef = props.viewportRef ?? ownScrollRef
  const innerHeight = useComputed$(() => props.numItems * props.itemHeight)
  const range = useSignal(computeVirtualRange(0, 0, props.itemHeight, props.numItems, props.overscan ?? 10))
  const viewportReady = useComputed$(() => viewportHeight.value > 0)
  const visibleIndexes = useComputed$(() => {
    const { startIndex, endIndex } = range.value
    if (endIndex < startIndex) return []
    return Array.from({ length: endIndex - startIndex + 1 }, (_, offset) => startIndex + offset)
  })

  useVisibleTask$(({ cleanup }) => {
    const scrollElement = scrollRef.value
    if (!scrollElement) return

    const updateViewportHeight = () => {
      viewportHeight.value = scrollElement.clientHeight
    }
    const resizeObserver = new ResizeObserver(updateViewportHeight)

    updateViewportHeight()
    if (props.initialScrollTop !== undefined) {
      scrollElement.scrollTop = props.initialScrollTop
      scrollTop.value = scrollElement.scrollTop
    }
    resizeObserver.observe(scrollElement)
    cleanup(() => resizeObserver.disconnect())
  })

  useTask$(({ track }) => {
    const targetRow = track(() => props.scrollToRow)
    const height = track(() => viewportHeight.value)
    const numItems = track(() => props.numItems)
    const itemHeight = track(() => props.itemHeight)
    if (targetRow === undefined || targetRow < 0 || targetRow >= numItems || height === 0) return

    const nextScrollTop = scrollTopForVirtualRow(scrollTop.value, height, itemHeight, targetRow, numItems)
    if (nextScrollTop !== undefined) scrollRef.value?.scrollTo({ top: nextScrollTop, behavior: 'auto' })
  })

  useTask$(({ track }) => {
    const top = track(() => scrollTop.value)
    const height = track(() => viewportHeight.value)
    const count = track(() => props.numItems)
    const itemHeight = track(() => props.itemHeight)
    const overscan = track(() => props.overscan ?? 10)
    const next = computeVirtualRange(top, height, itemHeight, count, overscan)
    if (next.startIndex !== range.value.startIndex || next.endIndex !== range.value.endIndex) {
      range.value = next
    }
  })

  useTask$(({ track }) => {
    const { startIndex, endIndex } = track(() => range.value)
    const ready = track(() => viewportReady.value)
    if (ready && startIndex <= endIndex) void props.onRangeChange?.(startIndex, endIndex)
  })

  const onScroll = $((_: UIEvent, element: HTMLDivElement) => {
    const top = element.scrollTop
    if (top === scrollTop.value) return
    scrollTop.value = top
    void props.onScrollPositionChange?.(top)
  })

  return (
    <div class="scroll min-h-0 h-full w-full overflow-y-auto overflow-x-hidden" onScroll$={onScroll} ref={scrollRef}>
      <div class={['inner relative', props.listWrapClass]} style={{ height: `${innerHeight.value}px` }}>
        {visibleIndexes.value.map((index) =>
          props.renderItem(
            {
              index,
              style: { position: 'absolute', top: `${index * props.itemHeight}px`, width: '100%' },
            },
            index.toString(),
            0
          )
        )}
        <Slot />
      </div>
    </div>
  )
})
