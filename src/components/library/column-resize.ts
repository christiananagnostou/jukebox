import { columnWidth, SONG_COLUMNS, type SongColumnId } from './columns'

/** Synchronous pointer capture and CSS-only drag previews; persist once on release. */
export function bindColumnResize(root: HTMLElement, commit: (id: SongColumnId, width: number) => void): () => void {
  let drag: { id: SongColumnId; target: HTMLElement; pointer: number; start: number; width: number } | undefined
  const down = (event: PointerEvent) => {
    const target = (event.target as Element).closest<HTMLElement>('[data-column-resize]')
    const column = SONG_COLUMNS.find((column) => column.id === target?.dataset.columnResize)
    if (!target || !column || event.button !== 0 || drag) return
    event.preventDefault()
    const width = Number.parseFloat(root.style.getPropertyValue(`--song-${column.id}-width`)) || column.width
    drag = { id: column.id, target, pointer: event.pointerId, start: event.clientX, width }
    target.focus({ preventScroll: true })
    target.setPointerCapture(event.pointerId)
    root.dataset.resizing = 'true'
  }
  const applyWidth = (id: SongColumnId, target: HTMLElement, width: number) => {
    root.style.setProperty(`--song-${id}-width`, `${width}px`)
    target.setAttribute('aria-valuenow', String(width))
  }
  const move = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return
    applyWidth(drag.id, drag.target, columnWidth(drag.id, drag.width + event.clientX - drag.start))
  }
  const finish = (event?: PointerEvent) => {
    if (!drag || (event && event.pointerId !== drag.pointer)) return
    const current = drag
    drag = undefined
    const width =
      event?.type === 'pointerup'
        ? columnWidth(current.id, current.width + event.clientX - current.start)
        : current.width
    applyWidth(current.id, current.target, width)
    delete root.dataset.resizing
    if (current.target.hasPointerCapture(current.pointer)) current.target.releasePointerCapture(current.pointer)
    if (width !== current.width) commit(current.id, width)
  }
  const keydown = (event: KeyboardEvent) => {
    const target = (event.target as Element).closest<HTMLElement>('[data-column-resize]')
    const column = SONG_COLUMNS.find((column) => column.id === target?.dataset.columnResize)
    if (!target || !column) return
    if (drag) {
      event.stopPropagation()
      if (event.key === 'Escape') {
        event.preventDefault()
        finish()
      }
      return
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return
    event.stopPropagation()
    event.preventDefault()
    const previous = Number.parseFloat(root.style.getPropertyValue(`--song-${column.id}-width`)) || column.width
    const width =
      event.key === 'Home'
        ? column.width
        : columnWidth(column.id, previous + (event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 40 : 10))
    applyWidth(column.id, target, width)
    commit(column.id, width)
  }
  const reset = (event: MouseEvent) => {
    const target = (event.target as Element).closest<HTMLElement>('[data-column-resize]')
    const column = SONG_COLUMNS.find((column) => column.id === target?.dataset.columnResize)
    if (!target || !column) return
    applyWidth(column.id, target, column.width)
    commit(column.id, column.width)
  }
  root.addEventListener('keydown', keydown)
  root.addEventListener('dblclick', reset)
  root.addEventListener('pointerdown', down)
  root.addEventListener('pointermove', move)
  root.addEventListener('pointerup', finish)
  root.addEventListener('pointercancel', finish)
  root.addEventListener('lostpointercapture', finish)
  root.setAttribute('data-resize-ready', '')
  const blur = () => finish()
  root.ownerDocument.defaultView?.addEventListener('blur', blur)
  return () => {
    finish()
    root.removeAttribute('data-resize-ready')
    root.ownerDocument.defaultView?.removeEventListener('blur', blur)
    root.removeEventListener('keydown', keydown)
    root.removeEventListener('dblclick', reset)
    root.removeEventListener('pointerdown', down)
    root.removeEventListener('pointermove', move)
    root.removeEventListener('pointerup', finish)
    root.removeEventListener('pointercancel', finish)
    root.removeEventListener('lostpointercapture', finish)
  }
}
