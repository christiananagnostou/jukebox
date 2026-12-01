import { $, component$, useComputed$, useContext, useOnWindow, useSignal } from '@builder.io/qwik'

import { JellyfinSongTable } from '~/components/library/JellyfinSongTable'
import { SourceBrowseFeedback } from '~/components/library/SourceBrowseFeedback'
import { SourceBrowseHeading } from '~/components/library/SourceBrowseHeading'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useSourceCatalog } from '~/hooks/useSourceCatalog'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { captureCatalogContinuation } from '~/services/catalog-continuation'
import { jellyfinCatalogQuery, queryJellyfinCatalog } from '~/services/catalog-browse'
import { jellyfinError, jellyfinSong, type JellyfinItem } from '~/services/jellyfin'
import { aggregateItemAt, AGGREGATE_PAGE_SIZE } from '~/services/library-client'
import type { JellyfinMusicSource } from '~/services/music-sources'
import { keyboardTargetOwnsKey } from '~/services/search-shortcut'

export const SourceSongs = component$<{ source: JellyfinMusicSource; preview: boolean }>((props) => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const direction = useSignal<'asc' | 'desc'>('asc')
  const { state, search, query, loadRange, refresh } = useSourceCatalog(
    props,
    $((source, query) => queryJellyfinCatalog(source, 'tracks', query, (item) => item)),
    direction
  )
  const cursor = useSignal<{ search: string; index: number }>()
  const activeIndex = useComputed$(() =>
    cursor.value?.search === search.value && cursor.value.index < state.total ? cursor.value.index : 0
  )
  const playbackError = useSignal('')
  const play = $(async (item: JellyfinItem, index: number) => {
    playbackError.value = ''
    cursor.value = { search: search.value, index }
    const slot = index % AGGREGATE_PAGE_SIZE
    const page = state.pages[String(Math.floor(index / AGGREGATE_PAGE_SIZE))]
    const matchingPage = page?.[slot]?.id === item.id
    const songs = matchingPage ? page.map((track) => jellyfinSong(track)) : [jellyfinSong(item)]
    const source = { kind: 'library', label: props.source.label } as const
    const continuation = matchingPage
      ? captureCatalogContinuation(
          { kind: 'jellyfin', query: jellyfinCatalogQuery(props.source, 'tracks', query.value) },
          state.total,
          index - slot,
          songs
        )
      : undefined
    try {
      await actions.playSelection($(() => ({ songs, index: matchingPage ? slot : 0, source, continuation })))
    } catch (error) {
      playbackError.value = jellyfinError(error)
    }
  })

  useOnWindow(
    'keydown',
    $(async (event: Event) => {
      const key = event as KeyboardEvent
      if (
        props.preview ||
        !state.total ||
        store.showKeyShortcuts ||
        event.defaultPrevented ||
        key.altKey ||
        key.ctrlKey ||
        key.metaKey ||
        keyboardTargetOwnsKey(key)
      )
        return
      const index = activeIndex.value
      if (key.key === 'Enter' || key.key === 'q') {
        const item = aggregateItemAt(state, index)
        if (!item) return
        if (key.key === 'Enter') await play(item, index)
        else
          await actions.enqueueSong(jellyfinSong(item)).catch((error: unknown) => {
            playbackError.value = jellyfinError(error)
          })
        return
      }
      const target =
        key.key === 'j'
          ? (index + 1) % state.total
          : key.key === 'k'
            ? (index + state.total - 1) % state.total
            : key.key === 'g'
              ? 0
              : key.key === 'G'
                ? Math.max(
                    0,
                    ...Object.entries(state.pages).map(
                      ([offset, rows]) => Number(offset) * AGGREGATE_PAGE_SIZE + rows.length - 1
                    )
                  )
                : undefined
      if (target === undefined) return
      key.preventDefault()
      cursor.value = { search: search.value, index: target }
      await loadRange(target, target)
    })
  )

  const previewCount = Math.min(6, state.total)
  return (
    <section class={props.preview ? 'source-browse-preview' : 'source-browse-full'} aria-label={props.source.label}>
      {props.preview ? (
        <SourceBrowseHeading
          source={props.source}
          hasMore={state.total > previewCount}
          onRefresh$={refresh}
          refreshing={state.status === 'refreshing'}
        />
      ) : (
        <PageToolbar title="Songs">
          <button type="button" onClick$={refresh} disabled={state.status === 'refreshing'}>
            {state.status === 'refreshing' ? 'Refreshing…' : 'Refresh music'}
          </button>
        </PageToolbar>
      )}
      <SourceBrowseFeedback
        noun="songs"
        search={search.value}
        status={state.status}
        total={state.total}
        error={state.error}
        onRetry$={refresh}
      />
      {playbackError.value && (
        <p class="source-browse-message" role="alert">
          {playbackError.value}
        </p>
      )}
      {state.total > 0 && (
        <JellyfinSongTable
          label={`Music library · ${props.source.label}`}
          catalog={state}
          previewCount={props.preview ? previewCount : undefined}
          selectedIndex={props.preview || !cursor.value ? undefined : activeIndex.value}
          onRangeChange$={loadRange}
          onPlay$={play}
          onQueueError$={$((error) => {
            playbackError.value = jellyfinError(error)
          })}
        />
      )}
    </section>
  )
})
