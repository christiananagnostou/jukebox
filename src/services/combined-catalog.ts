export interface CatalogSourceCount {
  id: string
  total: number
}

interface CatalogBand {
  ids: string[]
  start: number
  end: number
  firstOffset: number
}

export interface CatalogLayout {
  total: number
  bands: CatalogBand[]
}

// One row from every source per round. Once a source is exhausted, later
// rounds use the remaining sources. A band's size depends on counts alone.
export function catalogLayout(sources: CatalogSourceCount[]): CatalogLayout {
  const bands: CatalogBand[] = []
  const limits = [...new Set(sources.map(({ total }) => total).filter((total) => total > 0))].sort((a, b) => a - b)
  let total = 0
  let firstOffset = 0
  for (const limit of limits) {
    const ids = sources.filter((source) => source.total > firstOffset).map(({ id }) => id)
    const end = total + (limit - firstOffset) * ids.length
    bands.push({ ids, start: total, end, firstOffset })
    total = end
    firstOffset = limit
  }
  return { total, bands }
}

export function catalogSlot(layout: CatalogLayout, index: number): { id: string; offset: number } | undefined {
  if (index < 0 || index >= layout.total || !Number.isInteger(index)) return
  const band = layout.bands.find(({ end }) => index < end)
  if (!band) return
  const relative = index - band.start
  return {
    id: band.ids[relative % band.ids.length],
    offset: band.firstOffset + Math.floor(relative / band.ids.length),
  }
}

export function catalogRanges(layout: CatalogLayout, start: number, end: number) {
  const ranges = new Map<string, { start: number; end: number }>()
  for (const band of layout.bands) {
    const first = Math.max(0, start - band.start)
    const last = Math.min(band.end - band.start - 1, end - band.start)
    if (first > last) continue
    const count = band.ids.length
    for (const [slot, id] of band.ids.entries()) {
      const low = Math.ceil((first - slot) / count)
      const high = Math.floor((last - slot) / count)
      if (low > high) continue
      const range = ranges.get(id)
      ranges.set(id, { start: range?.start ?? band.firstOffset + low, end: band.firstOffset + high })
    }
  }
  return ranges
}
