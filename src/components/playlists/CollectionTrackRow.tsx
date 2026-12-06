import { $, component$, useContext, type QRL } from '@builder.io/qwik'

import type { ListItemStyle, PlaybackTrackView } from '~/App'
import { JellyfinTrackAvailability } from '~/components/library/JellyfinTrackAvailability'
import { SongRow } from '~/components/library/SongRow'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { collectionSong, type BuiltInCollectionItem } from '~/services/library-client'
import { getErrorMessage } from '~/utils/Errors'

import { formatLastPlayed } from './built-in-collections'

export const CollectionTrackRow = component$<{
  item: BuiltInCollectionItem
  remote: Record<string, PlaybackTrackView>
  index: number
  style: ListItemStyle
  onPlay$: QRL<() => void>
  onRetry$: QRL<(id: string) => void>
  onError$: QRL<(message: string) => void>
}>((props) => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const { item } = props
  const song = collectionSong(item.track, props.remote)
  const remoteTrack = props.remote[item.track.id]
  const title = remoteTrack?.state === 'unavailable' ? 'Unavailable track' : 'Loading track…'
  const lastPlayed = formatLastPlayed(item.lastPlayedAt)
  return (
    <SongRow
      index={props.index}
      style={props.style}
      song={{
        ...(song ?? { id: item.track.id, artist: '', album: '' }),
        title: song ? song.title || song.file || 'Untitled track' : title,
        favorRating: item.favoriteRating ?? song?.favorRating,
      }}
      playing={store.playback.current?.id === item.track.id}
      disabled={!song}
      onPlay$={props.onPlay$}
      onQueue$={
        song
          ? $(async () => {
              try {
                await actions.enqueueSong(song)
              } catch (error) {
                await props.onError$(getErrorMessage(error))
              }
            })
          : undefined
      }
    >
      {!song && (
        <span q:slot="status">
          <JellyfinTrackAvailability track={remoteTrack} onRetry$={() => props.onRetry$(item.track.id)} />
        </span>
      )}
      <span title={lastPlayed}>
        {item.playCount} plays · {lastPlayed}
      </span>
    </SongRow>
  )
})
