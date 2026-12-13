import { $, useOnWindow } from '@builder.io/qwik'
import { useNavigate } from '@builder.io/qwik-city'

import type { Store, StoreActions } from '~/App'
import { matchesNavigationShortcut, NAVIGATION_COMMANDS } from '~/services/app-commands'
import { keyboardTargetOwnsKey } from '~/services/search-shortcut'

export function useKeyboardShortcuts(store: Store, storeActions: StoreActions) {
  const nav = useNavigate()

  useOnWindow(
    'keydown',
    $((e: Event) => {
      const keyboardEvent = e as KeyboardEvent
      if (e.defaultPrevented || keyboardEvent.altKey || keyboardEvent.ctrlKey || keyboardEvent.metaKey) return
      const { key, code } = keyboardEvent
      if (store.showKeyShortcuts) {
        if (key === '?') {
          const dialog = document.querySelector<HTMLDialogElement>('.shortcuts-dialog')
          if (dialog?.open) dialog.close()
          else dialog?.showModal()
        }
        return
      }
      if (keyboardTargetOwnsKey(keyboardEvent)) return
      if (key === 'n' || code === 'MediaTrackNext') void storeActions.nextSong()
      if (key === 'N' || code === 'MediaTrackPrevious') void storeActions.prevSong()
      if (key === 'p') {
        if (store.playback.isPaused) {
          void storeActions.resumeSong()
        } else {
          void storeActions.pauseSong()
        }
      }

      for (const command of NAVIGATION_COMMANDS) {
        if (command.href && command.shortcut && matchesNavigationShortcut(keyboardEvent, command.shortcut)) {
          e.preventDefault()
          void nav(command.href)
          return
        }
      }
      if (key === '?') store.showKeyShortcuts = true
    })
  )
}
