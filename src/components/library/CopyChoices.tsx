import { component$, useSignal, type QRL } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { describeCopies, type CatalogCopy } from '~/services/catalog-groups'
import { libraryDestinationHref, type GroupDestination } from '~/services/library-destination'
import type { MusicSource } from '~/services/music-sources'

import { MusicSourceIcon } from './MusicSourceIcon'

export const CopyChoices = component$<{
  name: string
  copies: CatalogCopy[]
  sources: readonly MusicSource[]
  album?: GroupDestination
  onPlay$?: QRL<(copy: CatalogCopy) => void>
}>((props) => {
  const opened = useSignal(false)
  const dialog = useSignal<HTMLDialogElement>()
  const label = props.album ? 'Copies' : 'Play from…'
  return (
    <>
      <button
        type="button"
        class="catalog-copy-trigger"
        title={label}
        aria-label={`${label} ${props.name}`}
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
        class="catalog-copy-dialog"
        aria-label={`${label} ${props.name}`}
      >
        {opened.value && (
          <>
            <header>
              <h2>{props.name}</h2>
              <form method="dialog">
                <button class="page-utility-button" type="submit">
                  Close
                </button>
              </form>
            </header>
            <ul>
              {describeCopies(props.copies, props.sources).map((copy) => (
                <li key={copy.id}>
                  {props.album ? (
                    <Link
                      href={libraryDestinationHref({ ...props.album, copyId: copy.id })}
                      onClick$={() => dialog.value?.close()}
                    >
                      <span aria-hidden="true">
                        <MusicSourceIcon kind={copy.sourceId === 'local' ? 'local' : 'jellyfin'} />
                      </span>
                      {copy.label}
                    </Link>
                  ) : (
                    <button
                      type="button"
                      onClick$={() => {
                        dialog.value?.close()
                        return props.onPlay$?.({ id: copy.id, sourceId: copy.sourceId })
                      }}
                    >
                      <span aria-hidden="true">
                        <MusicSourceIcon kind={copy.sourceId === 'local' ? 'local' : 'jellyfin'} />
                      </span>
                      {copy.label}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </dialog>
    </>
  )
})
