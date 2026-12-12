const RETAINED_PAGES = 5

export function pageRange(start: number, end: number, size: number) {
  const first = Math.max(0, Math.floor(start / size))
  return [first, Math.max(first, Math.floor(end / size))] as const
}

export function itemAt<Item>(state: { pages: Record<string, Item[]> }, index: number, size: number): Item | undefined {
  return state.pages[Math.floor(index / size)]?.[index % size]
}

// Numeric property order breaks equal-distance ties in favor of the earlier page.
export function evictDistantPages(pages: Record<string, unknown>, start: number, end: number): string[] {
  const keys = Object.keys(pages)
  if (keys.length <= RETAINED_PAGES) return []
  const center = (start + end) / 2
  const evicted = keys.sort((a, b) => Math.abs(+a - center) - Math.abs(+b - center)).slice(RETAINED_PAGES)
  for (const key of evicted) delete pages[key]
  return evicted
}
