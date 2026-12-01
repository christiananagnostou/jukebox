import { $, component$, useContext, type QRL } from '@builder.io/qwik'

import { SongRow } from '~/components/library/SongRow'
import { SongTable, SONG_ROW_HEIGHT, BROWSE_SONG_COLUMNS, SongColumnLabels } from '~/components/library/SongTable'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { jellyfinSong, type JellyfinItem } from '~/services/jellyfin'
import { aggregateItemAt, type AggregateCatalogState } from '~/services/library-client'

const ALBUM_SONGS = ['track', ...BROWSE_SONG_COLUMNS] as const

export const JellyfinSongTable = component$<{
  label: string
  catalog: AggregateCatalogState<JellyfinItem>
  previewCount?: number
  album?: boolean
  selectedIndex?: number
  initialScrollTop?: number
  onScrollPositionChange$?: QRL<(top: number) => void>
  onRangeChange$: QRL<(start: number, end: number) => void>
  onPlay$: QRL<(item: JellyfinItem, index: number) => void>
  onQueueError$: QRL<(error: unknown) => void>
}>((view) => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  return (
    <div class="jellyfin-songs" data-album={view.album ? 'true' : undefined}>
      <SongTable
        label={view.label}
        count={view.previewCount ?? view.catalog.total}
        preview={view.previewCount !== undefined}
        scrollToRow={view.selectedIndex}
        initialScrollTop={view.initialScrollTop}
        onScrollPositionChange={view.onScrollPositionChange$}
        onRangeChange={view.onRangeChange$}
        renderItem={component$(({ index, style }) => {
          const item = aggregateItemAt(view.catalog, index)
          if (!item) return <div style={{ ...style, height: `${SONG_ROW_HEIGHT}px` }} />
          return (
            <SongRow
              key={item.id}
              index={index}
              style={style}
              song={jellyfinSong(item)}
              columns={view.album ? ALBUM_SONGS : BROWSE_SONG_COLUMNS}
              playing={store.playback.current?.id === item.id}
              selected={view.selectedIndex === index}
              onPlay$={$(() => view.onPlay$(item, index))}
              onQueue$={$(async () => {
                try {
                  await actions.enqueueSong(jellyfinSong(item))
                } catch (error) {
                  await view.onQueueError$(error)
                }
              })}
            />
          )
        })}
        renderHeader={component$(() => (
          <SongColumnLabels columns={view.album ? ALBUM_SONGS : BROWSE_SONG_COLUMNS} />
        ))}
      />
    </div>
  )
})
