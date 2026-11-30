export type SearchShortcutEvent = Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'key' | 'metaKey' | 'target'>

export function isEditableTarget(target: EventTarget | null): boolean {
  return (
    typeof Element !== 'undefined' &&
    target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable]') !== null
  )
}

export function keyboardTargetOwnsKey({ key, target }: Pick<KeyboardEvent, 'key' | 'target'>): boolean {
  return (
    isEditableTarget(target) ||
    (key === 'Enter' &&
      typeof Element !== 'undefined' &&
      target instanceof Element &&
      target.closest('button, a[href], summary, [role="button"], [role="link"]') !== null)
  )
}

export function shouldFocusLibrarySearch(event: SearchShortcutEvent): boolean {
  return event.key === '/' && !event.altKey && !event.ctrlKey && !event.metaKey && !isEditableTarget(event.target)
}
