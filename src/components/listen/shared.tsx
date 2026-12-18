import { $, component$, useContext, useSignal, useVisibleTask$, type QRL } from '@builder.io/qwik'

import type { useCatalogTracks } from '~/components/library'
import { CollectionPlay } from '~/components/library/CollectionControls'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { Shuffle } from '~/components/svg/PlaybackModeIcons'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { captureCatalogContinuation, readCatalogContinuation } from '~/services/catalog-continuation'
import { groupSong } from '~/services/catalog-groups'
import { isEditableTarget } from '~/services/search-shortcut'

export function useListenKeys(move: QRL<(step: number) => void>) {
  const store = useContext(StoreContext)
  useVisibleTask$(
    ({ cleanup }) => {
      // The toolbar owns its keys. Move focus into the chosen view after tab activation.
      if (document.activeElement?.matches('.listen-modes a')) {
        document.activeElement.closest<HTMLElement>('.listen')?.focus({ preventScroll: true })
      }
      const browse = (event: KeyboardEvent) => {
        if (
          store.showKeyShortcuts ||
          event.defaultPrevented ||
          event.isComposing ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.shiftKey ||
          isEditableTarget(event.target)
        )
          return
        if (
          event.target instanceof Element &&
          event.target.closest('dialog, [popover], .songs-header, [role="slider"], [role="separator"]')
        )
          return
        const step =
          event.key === 'ArrowLeft' || event.key === 'h' ? -1 : event.key === 'ArrowRight' || event.key === 'l' ? 1 : 0
        if (
          (step || ['j', 'k', 'g'].includes(event.key)) &&
          event.target instanceof Element &&
          event.target.closest('.listen button, .listen a')
        ) {
          event.target.closest<HTMLElement>('.listen')?.focus({ preventScroll: true })
        }
        if (!step) return
        event.preventDefault()
        void move(step)
      }
      window.addEventListener('keydown', browse)
      cleanup(() => window.removeEventListener('keydown', browse))
    },
    { strategy: 'document-ready' }
  )
}

export const ShuffleButton = component$<{ label: string; onPick$: QRL<() => void> }>(({ label, onPick$ }) => (
  <button class="listen-icon" type="button" aria-label={label} title={label} onClick$={onPick$}>
    <Shuffle />
  </button>
))

type Tracks = ReturnType<typeof useCatalogTracks>

// A long box set can scroll its first page out of the virtual table's cache.
async function startAvailable(tracks: Tracks) {
  const scope = tracks.scope.value
  if (!tracks.state.pages['0']) await tracks.loadRange(0, 0)
  return scope === tracks.scope.value && Boolean(tracks.state.pages['0']?.length)
}

async function queueSelection(tracks: Tracks) {
  if (!(await startAvailable(tracks))) throw new Error('Missing tracks')
  const { state } = tracks
  const query = state.metadata?.query
  if (!query || !state.total) throw new Error('Missing selection')
  const songs = (state.pages['0'] ?? []).flatMap((row) => (row.kind === 'tracks' ? [groupSong(row)] : []))
  if (!songs.length) throw new Error('Missing tracks')
  let next = captureCatalogContinuation({ kind: 'grouped', query, revision: state.revision }, state.total, 0, songs)
  while (next) {
    const page = await readCatalogContinuation(next, songs.length)
    if (page.state !== 'page') throw new Error('Queue limit reached')
    songs.push(...page.songs)
    next = page.next
  }
  return songs
}

export const ListenActions = component$<{ tracks: Tracks; label: string }>(({ tracks, label }) => {
  const actions = useContext(StoreActionsContext)
  const pending = useSignal(false)
  const added = useSignal('')
  const queue = $(async () => {
    if (pending.value) return
    const scope = tracks.scope.value
    pending.value = true
    tracks.actionError.value = ''
    try {
      const songs = await queueSelection(tracks)
      if (scope !== tracks.scope.value) return
      await actions.enqueueSong(songs)
      added.value = scope
    } catch {
      if (scope === tracks.scope.value) tracks.actionError.value = 'Could not queue these tracks. Try again.'
    } finally {
      pending.value = false
    }
  })
  useVisibleTask$(({ track, cleanup }) => {
    if (!track(() => added.value)) return
    const timer = setTimeout(() => (added.value = ''), 1600)
    cleanup(() => clearTimeout(timer))
  })
  const ready = tracks.state.status === 'ready' && tracks.state.total > 0
  const queued = added.value === tracks.scope.value
  return (
    <div class="listen-actions">
      <CollectionPlay
        label={label}
        disabled={!ready}
        onPlay$={$(async () => {
          if (await startAvailable(tracks)) await tracks.play(0)
        })}
      />
      <button
        class="page-utility-button"
        type="button"
        aria-label="Add all to queue"
        disabled={pending.value || !ready}
        onClick$={queue}
      >
        <NavigationIcon name={queued ? 'check' : 'plus'} />
        <span aria-live="polite">{queued ? 'Queued' : 'Queue'}</span>
      </button>
    </div>
  )
})
