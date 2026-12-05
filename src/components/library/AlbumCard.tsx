import { component$, Slot, type QRL } from '@builder.io/qwik'

import { MusicNote } from '~/components/svg/MusicNote'
import { libraryDestinationHref, type ArtistCredit, type LibraryDestination } from '~/services/library-destination'

import AlbumPlayButton from './AlbumPlayButton'
import { ArtistCredits } from './ArtistCredits'
import MetadataLink from './MetadataLink'
import { MusicSourceIcon } from './MusicSourceIcon'

interface AlbumCardTargetProps {
  class: string
  destination?: LibraryDestination
  ariaLabel?: string
  title?: string
}

const AlbumCardTarget = component$<AlbumCardTargetProps>((props) => {
  if (props.destination) {
    return (
      <MetadataLink destination={props.destination} class={props.class} ariaLabel={props.ariaLabel} title={props.title}>
        <Slot />
      </MetadataLink>
    )
  }
  return (
    <span class={props.class} title={props.title}>
      <Slot />
    </span>
  )
})

interface AlbumCardProps {
  title: string
  artist: string
  credits?: ArtistCredit[]
  artwork?: string
  year?: string
  priority?: boolean
  busy?: boolean
  albumDestination?: LibraryDestination
  artistDestination?: LibraryDestination
  sourceKind?: 'local' | 'jellyfin' | 'hidden'
  onPlay$: QRL<() => void>
}

export const AlbumCard = component$<AlbumCardProps>((props) => (
  <article
    class="album-card"
    data-catalog-item={props.albumDestination ? libraryDestinationHref(props.albumDestination) : undefined}
  >
    <AlbumCardTarget
      class="album-card-cover"
      destination={props.albumDestination}
      ariaLabel={`Open album ${props.title}`}
    >
      <span class="album-card-fallback" aria-hidden="true">
        <MusicNote height="20%" width="20%" />
      </span>
      {props.artwork && (
        <img
          key={props.artwork}
          src={props.artwork}
          alt=""
          width={250}
          height={250}
          loading={props.priority ? 'eager' : 'lazy'}
          fetchPriority={props.priority ? 'high' : undefined}
          decoding="async"
          onError$={(_, image) => (image.hidden = true)}
        />
      )}
    </AlbumCardTarget>
    <div class="album-card-details">
      <div class="album-card-heading">
        <AlbumCardTarget class="album-card-title" destination={props.albumDestination} title={props.title}>
          {props.title}
        </AlbumCardTarget>
        <AlbumPlayButton name={props.title} artist={props.artist} busy={props.busy} onPlay$={props.onPlay$} />
      </div>
      <ArtistCredits
        class="album-card-artist"
        credits={props.credits ?? [{ name: props.artist, destination: props.artistDestination }]}
      />
      <div class="album-card-meta">
        <span>{props.year || 'Year unknown'}</span>
        <Slot name="copies" />
        {props.sourceKind !== 'hidden' && (
          <MusicSourceIcon
            kind={
              props.sourceKind ?? (props.albumDestination && 'source' in props.albumDestination ? 'jellyfin' : 'local')
            }
          />
        )}
      </div>
    </div>
  </article>
))

export const AlbumCardPlaceholder = component$(() => (
  <div class="album-card album-card-loading" aria-hidden="true">
    <div class="album-card-cover" />
    <div class="album-card-details">
      <span class="album-card-loading-line" />
      <span class="album-card-loading-line" />
    </div>
  </div>
))
