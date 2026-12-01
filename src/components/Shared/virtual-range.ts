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

  const rowTop = targetRow * itemHeight
  const rowBottom = rowTop + itemHeight
  if (rowTop < scrollTop || itemHeight > viewportHeight) return rowTop === scrollTop ? undefined : rowTop
  if (rowBottom > scrollTop + viewportHeight) return rowBottom - viewportHeight
  return undefined
}
