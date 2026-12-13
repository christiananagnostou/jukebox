import { component$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'

import { StoreContext } from '~/routes/layout'
import { KEYBOARD_COMMAND_GROUPS } from '~/services/app-commands'

import { Backspace } from '../svg/Backspace'
import { Command } from '../svg/Command'
import { Shift } from '../svg/Shift'

export const ShortcutsModal = component$(() => {
  const store = useContext(StoreContext)

  const dialog = useSignal<HTMLDialogElement>()
  useVisibleTask$(
    () => {
      dialog.value?.showModal()
    },
    { strategy: 'document-ready' }
  )

  return (
    <dialog
      ref={dialog}
      class="shortcuts-dialog"
      aria-label="Keyboard shortcuts"
      onClose$={(_, panel) => {
        if (!panel.open) store.showKeyShortcuts = false
      }}
      onClick$={(event, panel) => {
        if (event.target === panel) panel.close()
      }}
    >
      <div class="shortcuts-content">
        <header>
          <h2>Keyboard shortcuts</h2>
          <form method="dialog">
            <button class="page-utility-button" type="submit">
              Close
            </button>
          </form>
        </header>
        {KEYBOARD_COMMAND_GROUPS.map((shortcutGroup, i) => (
          <div key={i}>
            <span class="pb-2 -mb-1 border-b border-slate-700 w-full text-gray-200 text-center block">
              {shortcutGroup.title}
            </span>

            {shortcutGroup.commands.map((shortcut) => (
              <span key={shortcut.command} class="flex justify-between mt-4 w-64 text-sm">
                <span>{shortcut.command}</span>

                <span class="flex align-center">
                  {shortcut.key?.split(' ').map((key) => (
                    <kbd
                      key={key}
                      class="ml-1 text-[10px] leading-[110%] py-[4px] px-[3px] min-w-[20px] inline-grid place-items-center text-center rounded bg-gray-700"
                    >
                      {(() => {
                        if (key === '⇧') return <Shift />
                        if (key === '⌘') return <Command />
                        if (key === '⌫') return <Backspace />
                        return key
                      })()}
                    </kbd>
                  ))}
                </span>
              </span>
            ))}
          </div>
        ))}
      </div>
    </dialog>
  )
})
