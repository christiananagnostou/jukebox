import {
  $,
  component$,
  noSerialize,
  useContext,
  useSignal,
  useStore,
  useVisibleTask$,
  type NoSerialize,
} from '@builder.io/qwik'
import { convertFileSrc } from '@tauri-apps/api/core'

import type { AlbumSummary, AggregateCatalogState } from '~/App'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { AggregatePager, aggregateItemAt, loadTrackSelection, queryAlbums } from '~/services/library-client'
import { albumSummaryDestination, albumSummaryTrackQuery, artistDestination } from '~/services/library-destination'
import { LOCAL_SOURCE } from '~/services/music-sources'

import { AlbumCard, AlbumCardPlaceholder } from './AlbumCard'
import { AlbumGrid } from './AlbumGrid'
import { catalogEmptyState } from './GroupedCatalogFeedback'

export const LocalArtistAlbums = component$<{ artist: string; search: string }>((props) => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const state = useStore<AggregateCatalogState<AlbumSummary>>({
    pages: {},
    revision: 0,
    total: 0,
    status: 'loading',
    error: '',
  })
  const pager = useSignal<NoSerialize<AggregatePager<AlbumSummary>>>()
  const range = useSignal({ start: 0, end: 0 })
  const playbackError = useSignal('')
  const refresh = $(() => pager.value?.refresh(range.value.start, range.value.end))

  useVisibleTask$(
    ({ track, cleanup }) => {
      const artist = track(() => props.artist)
      const q = track(() => props.search)
      const direction = track(() => (store.sorting.endsWith('-desc') ? 'desc' : 'asc'))
      const reader = new AggregatePager(state, queryAlbums)
      pager.value = noSerialize(reader)
      void reader.reset({ artist, q, direction })
      cleanup(() => reader.dispose())
    },
    { strategy: 'document-ready' }
  )

  const observedRevision = useSignal(store.libraryCatalog.refreshKey)
  useVisibleTask$(
    ({ track }) => {
      const revision = track(() => store.libraryCatalog.refreshKey)
      if (revision !== observedRevision.value) {
        observedRevision.value = revision
        void refresh()
      }
    },
    { strategy: 'document-ready' }
  )

  const play = $(async (album: AlbumSummary) => {
    playbackError.value = ''
    const tracks = albumSummaryTrackQuery(album)
    if (!tracks) return
    try {
      await actions.playSelection(
        $(async (signal: AbortSignal) => ({
          songs: await loadTrackSelection(tracks, { signal }),
          index: 0,
          source: { kind: 'album', label: album.name },
        }))
      )
    } catch {
      playbackError.value = 'Jukebox could not prepare this album.'
    }
  })

  return (
    <section class="source-browse-full" aria-label="Artist albums">
      {state.status === 'error' ? (
        <div class="source-browse-message source-browse-error" role="status">
          <span>
            {LOCAL_SOURCE.label}. {state.error}
          </span>
          <button type="button" class="page-utility-button" onClick$={refresh}>
            Retry
          </button>
        </div>
      ) : state.status === 'loading' ? (
        <span class="sr-only" role="status">
          Loading albums…
        </span>
      ) : null}
      <AlbumGrid
        count={state.total || (state.status === 'loading' ? 12 : 0)}
        onRangeChange={$(async (start, end) => {
          range.value = { start, end }
          await pager.value?.ensureRange(start, end)
        })}
        renderItem={component$(({ index, priority }) => {
          const album = aggregateItemAt(state, index)
          if (!album) return <AlbumCardPlaceholder />
          return (
            <AlbumCard
              key={JSON.stringify([album.isCompilation, album.artistValue, album.value])}
              title={album.name}
              artist={album.artist}
              artistDestination={album.isCompilation ? undefined : artistDestination(album.artistValue)}
              artwork={album.visualsPath ? convertFileSrc(album.visualsPath) : undefined}
              year={album.date}
              albumDestination={albumSummaryDestination(album)}
              priority={priority}
              onPlay$={$(() => play(album))}
            />
          )
        })}
      >
        {state.status === 'ready' && !state.total && catalogEmptyState({ view: 'albums', q: props.search })}
      </AlbumGrid>
      {playbackError.value && (
        <p class="source-browse-message" role="alert">
          {playbackError.value}
        </p>
      )}
    </section>
  )
})
