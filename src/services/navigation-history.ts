const KEY = 'jukeboxHistory'

type Entry = { session: string; index: number }
export type HistoryControls = { back: boolean; forward: boolean }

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
  markedReplace(history.state, '')
  history.replaceState = markedReplace
  history.pushState = markedPush
  win.addEventListener('popstate', pop)
  publish()
  return () => {
    if (history.replaceState === markedReplace) history.replaceState = replace
    if (history.pushState === markedPush) history.pushState = push
    win.removeEventListener('popstate', pop)
  }
}
