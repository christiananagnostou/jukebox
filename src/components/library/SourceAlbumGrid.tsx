import {
  $,
  component$,
  noSerialize,
  useComputed$,
  useContext,
  useSignal,
  useStore,
  useTask$,
  useVisibleTask$,
  type NoSerialize,
} from '@builder.io/qwik'

import { AlbumCard, AlbumCardPlaceholder } from '~/components/library/AlbumCard'
import { ALBUM_GRID_GAP, AlbumGrid, albumGridColumns } from '~/components/library/AlbumGrid'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { loadJellyfinAlbum } from '~/jellyfin/playback'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { querySourceAlbums, type CatalogAlbum } from '~/services/catalog-albums'
import { jellyfinBrowseCache, jellyfinError, jellyfinItemId } from '~/services/jellyfin'
import {
  aggregateItemAt,
  AggregatePager,
  loadTrackSelection,
  type AggregateCatalogState,
} from '~/services/library-client'
import { LIBRARY_SEARCH_DELAY_MS } from '~/services/library-search'
import type { MusicSource } from '~/services/music-sources'

const SOURCE_PREVIEW_SIZE = 6

export const SourceAlbumGrid = component$<{ source: MusicSource; preview: boolean }>((props) => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const state = useStore<AggregateCatalogState<CatalogAlbum>>({
    error: '',
    pages: {},
    revision: 0,
    status: 'loading',
    total: 0,
  })
  const pager = useSignal<NoSerialize<AggregatePager<CatalogAlbum>>>()
  const playbackError = useSignal('')
  const region = useSignal<HTMLElement>()
  const previewColumns = useSignal(SOURCE_PREVIEW_SIZE)
  const search = useComputed$(() => store.searchTerms.local ?? '')
  const direction = useComputed$(() => (store.sorting.endsWith('-desc') ? 'desc' : 'asc'))
  const refreshKey = useSignal(store.libraryCatalog.refreshKey)

  useVisibleTask$(
    ({ cleanup }) => {
      const source = props.source
      const controller = new AggregatePager(state, (query) => querySourceAlbums(source, query))
      pager.value = noSerialize(controller)
      void controller.reset({ q: search.value, direction: direction.value })
      cleanup(() => controller.dispose())
    },
    { strategy: 'document-ready' }
  )

  useVisibleTask$(({ track, cleanup }) => {
    const element = track(() => (props.preview ? region.value : undefined))
    if (!element) return
    const measure = () => {
      previewColumns.value = Math.min(SOURCE_PREVIEW_SIZE, albumGridColumns(element.clientWidth - 2 * ALBUM_GRID_GAP))
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    cleanup(() => observer.disconnect())
  })

  useTask$(({ track, cleanup }) => {
    const q = track(() => search.value)
    const directionValue = track(() => direction.value)
    const timer = setTimeout(() => void pager.value?.reset({ direction: directionValue, q }), LIBRARY_SEARCH_DELAY_MS)
    cleanup(() => clearTimeout(timer))
  })

  useTask$(({ track }) => {
    const revision = track(() => store.libraryCatalog.refreshKey)
    if (props.source.kind === 'local' && revision !== refreshKey.value) {
      refreshKey.value = revision
      void pager.value?.reload()
    }
  })

  const play = $(async (album: CatalogAlbum) => {
    playbackError.value = ''
    try {
      await actions.playSelection(
        $(async (signal: AbortSignal) => {
          if (album.kind === 'local') {
            if (!album.tracks) return undefined
            return {
              songs: await loadTrackSelection(album.tracks, { signal }),
              index: 0,
              source: { kind: 'album', label: album.title },
            }
          }
          const songs = await loadJellyfinAlbum(
            album.source.libraryId,
            jellyfinItemId(album.item.id),
            album.artwork || '',
            (query) => jellyfinBrowseCache.load({ ...query, sourceId: album.source.id }),
            () => signal.aborted
          )
          return {
            songs,
            index: 0,
            source: { kind: 'album', label: album.title, jellyfinCollectionId: album.id },
          }
        })
      )
    } catch (error) {
      playbackError.value = album.kind === 'jellyfin' ? jellyfinError(error) : 'Jukebox could not prepare this album.'
    }
  })

  const renderAlbum = component$<{ album: CatalogAlbum; priority?: boolean }>(({ album, priority }) => (
    <AlbumCard
      title={album.title}
      artist={album.artist}
      credits={album.credits}
      artwork={album.artwork}
      year={album.year}
      trackCount={album.trackCount}
      albumDestination={album.destination}
      priority={priority}
      onPlay$={$(() => play(album))}
    />
  ))

  return (
    <section
      ref={region}
      class={props.preview ? 'source-album-preview' : 'source-album-grid'}
      aria-label={props.source.label}
      style={props.preview ? { '--source-album-columns': String(previewColumns.value) } : undefined}
    >
      {props.preview && (
        <div class="source-album-heading">
          <NavigationIcon name={props.source.kind === 'jellyfin' ? 'jellyfin' : 'folder'} />
          <h2>{props.source.label}</h2>
          {state.total > previewColumns.value && (
            <button
              type="button"
              class="page-utility-button"
              onClick$={() =>
                actions.selectMusicScope({
                  kind: 'selected',
                  sourceIds: [props.source.id],
                })
              }
            >
              Browse all
              <span class="sr-only"> from {props.source.label}</span>
            </button>
          )}
        </div>
      )}
      {state.status === 'error' ? (
        <div class="source-album-message" role="status">
          <p>{state.error}</p>
          <button
            type="button"
            class="page-utility-button"
            onClick$={() => {
              if (props.source.kind === 'jellyfin') jellyfinBrowseCache.clear()
              return pager.value?.reload()
            }}
          >
            Retry
          </button>
        </div>
      ) : state.status === 'loading' ? (
        <div class="source-album-preview-cards" aria-label="Loading albums" aria-busy="true">
          {Array.from({ length: previewColumns.value }, (_, index) => (
            <AlbumCardPlaceholder key={index} />
          ))}
        </div>
      ) : state.total === 0 ? (
        <p class="source-album-message">{search.value ? 'No albums match your search.' : 'No albums here yet.'}</p>
      ) : props.preview ? (
        <div class="source-album-preview-cards">
          {(state.pages['0'] || [])
            .slice(0, previewColumns.value)
            .map((album, index) => renderAlbum({ album, priority: index < 2 }, album.id, 0))}
        </div>
      ) : (
        <AlbumGrid
          count={state.total}
          onRangeChange={$((start, end) => pager.value?.ensureRange(start, end))}
          renderItem={component$(({ index, priority }) => {
            const album = aggregateItemAt(state, index)
            return album ? renderAlbum({ album, priority }, album.id, 0) : <AlbumCardPlaceholder />
          })}
        />
      )}
      {playbackError.value && (
        <p class="source-album-message" role="alert">
          {playbackError.value}
        </p>
      )}
    </section>
  )
})
