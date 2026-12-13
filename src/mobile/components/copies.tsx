import { component$, useContext, useSignal } from '@builder.io/qwik'

import { MusicSourceIcon } from '~/components/library/MusicSourceIcon'
import { describeCopies, type CatalogCopy } from '~/services/catalog-groups'
import type { GroupDestination } from '~/services/library-destination'
import { resolveMusicScope } from '~/services/music-sources'

import { MobileContext } from '../context'

export const MobileCopyChoices = component$<{
  copies: CatalogCopy[]
  title: string
  album?: GroupDestination
  playback?: { id: string; sourceId: string; generation: number }
}>((props) => {
  const { library, runtime } = useContext(MobileContext)
  const opened = useSignal(false)
  const dialog = useSignal<HTMLDialogElement>()
  const label = props.album ? 'Copies' : 'Play from…'
  if (props.copies.length < 2) return null
  return (
    <>
      <button
        type="button"
        class="quiet-action copy-trigger"
        aria-label={`${label} ${props.title}`}
        aria-haspopup="dialog"
        onClick$={() => {
          opened.value = true
          dialog.value?.showModal()
        }}
      >
        {props.album ? label : <span aria-hidden="true">···</span>}
      </button>
      <dialog
        ref={dialog}
        onClose$={(_, panel) => {
          if (!panel.open) opened.value = false
        }}
        class="copy-dialog"
        aria-label={`${label} ${props.title}`}
      >
        {opened.value && (
          <>
            <header>
              <strong>{props.title}</strong>
              <form method="dialog">
                <button class="quiet-action" type="submit">
                  Close
                </button>
              </form>
            </header>
            {describeCopies(props.copies, resolveMusicScope(library.sources).sources).map((copy) => (
              <button
                key={copy.id}
                type="button"
                class="copy-option"
                data-player-action={props.playback ? 'track' : undefined}
                data-track-id={props.playback?.id}
                data-copy-id={copy.id}
                data-source-id={props.playback?.sourceId}
                data-browse-generation={props.playback?.generation}
                onClick$={() => {
                  dialog.value?.close()
                  if (props.album)
                    return runtime.value?.openCollection({ ...props.album, copyId: copy.id }, props.title)
                }}
              >
                <span aria-hidden="true">
                  <MusicSourceIcon kind={copy.sourceId === 'local' ? 'local' : 'jellyfin'} />
                </span>
                {copy.label}
              </button>
            ))}
          </>
        )}
      </dialog>
    </>
  )
})
