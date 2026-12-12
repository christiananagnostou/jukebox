import { isEditableTarget } from './search-shortcut'

const KEY = 'jukeboxHistory'

type Entry = { session: string; index: number }
export type HistoryControls = { back: boolean; forward: boolean }

function historyKey(event: KeyboardEvent): keyof HistoryControls | undefined {
  if (event.isComposing || event.ctrlKey || event.shiftKey) return
  const { key, altKey, metaKey } = event
  if (!altKey && !metaKey) {
    if (key === 'BrowserBack') return 'back'
    if (key === 'BrowserForward') return 'forward'
  }
  if (metaKey && !altKey) {
    if (key === '[') return 'back'
    if (key === ']') return 'forward'
  }
  if (altKey && !metaKey && !isEditableTarget(event.target)) {
    if (key === 'ArrowLeft') return 'back'
    if (key === 'ArrowRight') return 'forward'
  }
}

export function bindNavigationHistory(win: Window, update: (controls: HistoryControls) => void) {
  const { history } = win
  const read = (): Entry | undefined => history.state?.[KEY]
  let entry = read() ?? { session: crypto.randomUUID(), index: 0 }
  const storageKey = KEY + ':' + entry.session
  let end = entry.index
  try {
    end = Math.max(end, Number(win.sessionStorage.getItem(storageKey)) || 0)
  } catch {
    /* Session storage is optional. */
  }

  const publish = () => update({ back: entry.index > 0, forward: entry.index < end })
  const push = history.pushState
  const replace = history.replaceState
  const markedReplace: History['replaceState'] = (data, title, url) => {
    replace.call(history, { ...data, [KEY]: entry }, title, url)
  }
  const markedPush: History['pushState'] = (data, title, url) => {
    const next = { ...entry, index: entry.index + 1 }
    push.call(history, { ...data, [KEY]: next }, title, url)
    entry = next
    end = next.index
    try {
      win.sessionStorage.setItem(storageKey, String(end))
    } catch {
      /* Keep in-memory history available. */
    }
    publish()
  }
  const pop = () => {
    const target = read()
    if (target?.session === entry.session) entry = target
    publish()
  }
  // Wry traverses history after an uncancelled mouseup. Activate the actual
  // toolbar control instead so disabled states and browse checkpoints apply.
  const activate = (event: Event, direction: keyof HistoryControls) => {
    if (event.defaultPrevented || !event.cancelable) return
    const button = win.document.querySelector<HTMLButtonElement>(`button[data-history-direction="${direction}"]`)
    if (!button) return
    event.preventDefault()
    button.click()
  }
  const mouseUp = (event: MouseEvent) => {
    if (event.button === 3) activate(event, 'back')
    if (event.button === 4) activate(event, 'forward')
  }
  const keyDown = (event: KeyboardEvent) => {
    const direction = historyKey(event)
    if (direction) activate(event, direction)
  }
  markedReplace(history.state, '')
  history.replaceState = markedReplace
  history.pushState = markedPush
  win.addEventListener('popstate', pop)
  win.addEventListener('mouseup', mouseUp)
  win.addEventListener('keydown', keyDown)
  publish()
  return () => {
    if (history.replaceState === markedReplace) history.replaceState = replace
    if (history.pushState === markedPush) history.pushState = push
    win.removeEventListener('popstate', pop)
    win.removeEventListener('mouseup', mouseUp)
    win.removeEventListener('keydown', keyDown)
  }
}
