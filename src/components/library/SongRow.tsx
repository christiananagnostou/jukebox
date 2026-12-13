import { component$, Slot, useComputed$, useContext, type QRL } from '@builder.io/qwik'

import type { ListItemStyle, Song } from '~/App'
import { parseJellyfinId } from '~/jellyfin/identity.js'
import { StoreContext } from '~/routes/layout'
import { artistCredits, trackMetadataDestinations, type GroupDestination } from '~/services/library-destination'

import { PlaybackIndicator } from '../Shared/PlaybackIndicator'
import { Star0 } from '../svg/Star0'
import { Star1 } from '../svg/Star1'
import { Star2 } from '../svg/Star2'
import { ArtistCredits } from './ArtistCredits'
import { VisibleSongColumns } from './column-settings'
import { songDuration } from './columns'
import MetadataLink from './MetadataLink'
import { TrackSourceIcon } from './MusicSourceIcon'
import { SONG_ROW_HEIGHT } from './SongTable'
import { TrackMenu } from './track-menu'

const RatingIcon = ({ rating }: { rating: Song['favorRating'] }) =>
  rating === 2 ? <Star2 /> : rating === 1 ? <Star1 /> : <Star0 />

function formatDateAdded(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '-'

  return `${date.getMonth() + 1}-${date.getDate()}-${String(date.getFullYear()).slice(-2)}`
}

type RowTrack = Pick<Song, 'id' | 'title' | 'artist' | 'album'> & Partial<Song>

interface SongRowProps {
  index: number
  song: RowTrack
  style: ListItemStyle
  disabled?: boolean
  selected?: boolean
  playing?: boolean
  onPlay$: QRL<() => void>
  onRate$?: QRL<(rating: Song['favorRating']) => void>
  onQueue$?: QRL<() => void>
  playingSourceId?: string
  artistDestination?: GroupDestination
  albumDestination?: GroupDestination
}

export const SongRow = component$<SongRowProps>(
  ({
    index,
    song,
    disabled,
    style,
    playing,
    selected,
    onPlay$,
    onRate$,
    onQueue$,
    playingSourceId,
    artistDestination,
    albumDestination,
  }) => {
    const columns = useContext(VisibleSongColumns)
    const openMenu = useContext(TrackMenu)
    const store = useContext(StoreContext)
    const rating = useComputed$(() => store.pendingRatings?.[song.id] ?? song.favorRating ?? 0)
    const nextRating = useComputed$(() => ((rating.value + 1) % 3) as Song['favorRating'])
    const albumLink = useComputed$(() => albumDestination ?? trackMetadataDestinations(song).album)

    return (
      <div
        role="row"
        aria-rowindex={index + 2}
        data-catalog-item={song.id}
        data-queueable={onQueue$ && !disabled ? 'true' : undefined}
        preventdefault:contextmenu={!!onQueue$ && !disabled}
        onContextMenu$={(event, row) => {
          if (onQueue$ && !disabled) return openMenu(row, event.clientX, event.clientY, onQueue$)
        }}
        data-selected={selected ? 'true' : undefined}
        data-playing={playing ? 'true' : undefined}
        style={{ ...style, height: `${SONG_ROW_HEIGHT}px` }}
        class="songs-grid songs-row"
      >
        {columns.value.map(({ id: column }) => (
          <span key={column} role="cell" class="songs-cell" data-column={column}>
            {column === 'title' && <span class="song-playback-cell">{playing && <PlaybackIndicator />}</span>}
            {column === 'title' && (
              <button
                type="button"
                class="songs-title"
                disabled={disabled}
                title={song.title}
                aria-label={disabled ? song.title : `Play ${song.title} by ${song.artist || 'Unknown artist'}`}
                onClick$={onPlay$}
              >
                {song.title}
              </button>
            )}

            {column === 'title' && disabled && <Slot name="status" />}
            {column === 'artist' && (
              <ArtistCredits
                credits={
                  artistDestination ? [{ name: song.artist, destination: artistDestination }] : artistCredits(song)
                }
                class="truncate"
                fallback="-"
              />
            )}

            {column === 'album' &&
              (albumLink.value ? (
                <MetadataLink destination={albumLink.value} class="truncate" title={`Open ${song.album}`}>
                  {song.album}
                </MetadataLink>
              ) : (
                <span class="truncate">{song.album || '-'}</span>
              ))}
            {column === 'duration' && songDuration(song.duration ?? '')}
            {column === 'source' && (song.id ? <TrackSourceIcon id={playingSourceId || song.id} /> : '–')}
            {column === 'track' && (song.trackNumber || '-')}
            {column === 'hertz' && (song.sampleRate || '-')}
            {column === 'date' && (song.date || '-')}
            {column === 'date-added' && formatDateAdded(song.dateAdded ?? '')}
            {column === 'fave' &&
              (onRate$ ? (
                <button
                  type="button"
                  class="songs-favorite"
                  aria-label={`Set favorite rating to ${nextRating.value}`}
                  disabled={store.pendingRatings?.[song.id] !== undefined}
                  title={`Favorite rating: ${rating.value}`}
                  onClick$={(event) => {
                    event.stopPropagation()
                    return onRate$(nextRating.value)
                  }}
                >
                  <RatingIcon rating={rating.value} />
                </button>
              ) : song.favorRating !== undefined && (!parseJellyfinId(song.id) || song.favorRating > 0) ? (
                <span class="songs-favorite" role="img" aria-label={`Favorite rating: ${song.favorRating}`}>
                  <RatingIcon rating={song.favorRating} />
                </span>
              ) : (
                '–'
              ))}
            {(column === 'history' || column === 'manage') && <Slot />}
            {column === 'title' && <Slot name="copies" />}
          </span>
        ))}
      </div>
    )
  }
)
