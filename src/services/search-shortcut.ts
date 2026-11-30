export interface SearchShortcutEvent {
  altKey: boolean
  ctrlKey: boolean
  key: string
  metaKey: boolean
}

export function isEditableTarget(target: EventTarget | null): boolean {
  return (
    typeof Element !== 'undefined' &&
    target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable]') !== null
  )
}

export function shouldFocusLibrarySearch(event: SearchShortcutEvent, isTyping: boolean): boolean {
  return event.key === '/' && !isTyping && !event.altKey && !event.ctrlKey && !event.metaKey
}
