import { component$, useComputed$, type QRL } from '@builder.io/qwik'

import type { ListItemStyle, Song } from '~/App'
import type { CatalogCopy } from '~/services/catalog-groups'
import { artistCredits, trackMetadataDestinations, type GroupDestination } from '~/services/library-destination'
import type { MusicSource } from '~/services/music-sources'

import { SoundBars } from '../Shared/SoundBars'
import { Star0 } from '../svg/Star0'
import { Star1 } from '../svg/Star1'
import { Star2 } from '../svg/Star2'
import { ArtistCredits } from './ArtistCredits'
import { songDuration, type SongColumnId } from './columns'
import { CopyChoices } from './CopyChoices'
import MetadataLink from './MetadataLink'
import { TrackSourceIcon } from './MusicSourceIcon'
import { SONG_ROW_HEIGHT } from './SongTable'

function formatDateAdded(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '-'

  return `${date.getMonth() + 1}-${date.getDate()}-${String(date.getFullYear()).slice(-2)}`
}

export type SongRowColumn = SongColumnId | 'queue'

interface SongRowProps {
  index: number
  song: Song
  style: ListItemStyle
  columns: readonly SongRowColumn[]
  selected?: boolean
  playing?: boolean
  onPlay$: QRL<() => void>
  onRate$?: QRL<(rating: Song['favorRating']) => void>
  onQueue$?: QRL<() => void>
  sourceGutter?: boolean
  playingSourceId?: string
  copies?: { origins: CatalogCopy[]; sources: MusicSource[] }
  artistDestination?: GroupDestination
  albumDestination?: GroupDestination
  onPlayCopy$?: QRL<(copy: CatalogCopy) => void>
}

export const SongRow = component$<SongRowProps>(
  ({
    index,
    song,
    columns,
    style,
    playing,
    selected,
    onPlay$,
    onRate$,
    onQueue$,
    sourceGutter,
    playingSourceId,
    copies,
    artistDestination,
    albumDestination,
    onPlayCopy$,
  }) => {
    const nextRating = useComputed$(() => ((song.favorRating + 1) % 3) as Song['favorRating'])
    const albumLink = useComputed$(() => albumDestination ?? trackMetadataDestinations(song).album)

    return (
      <div
        role="row"
        aria-rowindex={index + 2}
        data-catalog-item={song.id}
        data-selected={selected ? 'true' : undefined}
        data-playing={playing ? 'true' : undefined}
        style={{ ...style, height: `${SONG_ROW_HEIGHT}px` }}
        class="songs-grid songs-row"
      >
        <span role="cell">
          <SoundBars show={Boolean(playing)} />
        </span>
        {sourceGutter !== false && (
          <span role="cell" class="songs-source">
            <TrackSourceIcon id={song.id} />
          </span>
        )}
        {columns.map((column) => (
          <span key={column} role="cell" class="songs-cell" data-column={column}>
            {column === 'title' && (
              <button
                type="button"
                class="songs-title"
                title={song.title}
                aria-label={`Play ${song.title} by ${song.artist || 'Unknown artist'}`}
                onClick$={onPlay$}
              >
                {song.title}
              </button>
            )}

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
            {column === 'duration' && songDuration(song.duration)}
            {column === 'source' && <TrackSourceIcon id={playingSourceId || song.id} />}
            {column === 'track' && (song.trackNumber || '-')}
            {column === 'hertz' && (song.sampleRate || '-')}
            {column === 'date' && (song.date || '-')}
            {column === 'date-added' && formatDateAdded(song.dateAdded)}
            {column === 'fave' && onRate$ && (
              <button
                type="button"
                class="songs-favorite"
                aria-label={`Set favorite rating to ${nextRating.value}`}
                title={`Favorite rating: ${song.favorRating}`}
                onClick$={(event) => {
                  event.stopPropagation()
                  void onRate$(nextRating.value)
                }}
              >
                {song.favorRating === 0 && <Star0 />}
                {song.favorRating === 1 && <Star1 />}
                {song.favorRating === 2 && <Star2 />}
              </button>
            )}
            {column === 'queue' && onQueue$ && (
              <button
                type="button"
                class="songs-queue"
                aria-label={`Queue ${song.title}`}
                title="Add to queue"
                onClick$={onQueue$}
              >
                <svg
                  aria-hidden="true"
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.5"
                >
                  <path d="M4 6h12M4 11h12M4 16h7M17 14v8M13 18h8" />
                </svg>
              </button>
            )}
            {column === 'queue' && copies && copies.origins.length > 1 && (
              <CopyChoices name={song.title} copies={copies.origins} sources={copies.sources} onPlay$={onPlayCopy$} />
            )}
          </span>
        ))}
      </div>
    )
  }
)
