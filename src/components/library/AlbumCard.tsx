import { component$, Slot, type QRL } from '@builder.io/qwik'

import type { LibraryDestination } from '~/services/library-destination'
import { MusicNote } from '~/components/svg/MusicNote'
import AlbumPlayButton from './AlbumPlayButton'
import MetadataLink from './MetadataLink'

interface AlbumCardTargetProps {
  class: string
  destination?: LibraryDestination
  onOpen$?: QRL<() => void>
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
  if (props.onOpen$) {
    return (
      <button
        type="button"
        class={props.class}
        aria-label={props.ariaLabel}
        title={props.title}
        onClick$={props.onOpen$}
      >
        <Slot />
      </button>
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
  artwork?: string
  year?: string
  trackCount?: number
  priority?: boolean
  busy?: boolean
  albumDestination?: LibraryDestination
  artistDestination?: LibraryDestination
  onOpen$?: QRL<() => void>
  onPlay$: QRL<() => void>
}

export const AlbumCard = component$<AlbumCardProps>((props) => (
  <article class="album-card">
    <AlbumCardTarget
      class="album-card-cover"
      destination={props.albumDestination}
      onOpen$={props.onOpen$}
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
        <AlbumCardTarget
          class="album-card-title"
          destination={props.albumDestination}
          onOpen$={props.onOpen$}
          title={props.title}
        >
          {props.title}
        </AlbumCardTarget>
        <AlbumPlayButton name={props.title} artist={props.artist} busy={props.busy} onPlay$={props.onPlay$} />
      </div>
      <AlbumCardTarget class="album-card-artist" destination={props.artistDestination} title={props.artist}>
        {props.artist || 'Unknown artist'}
      </AlbumCardTarget>
      <div class="album-card-meta">
        <span>{props.year || 'Year unknown'}</span>
        {props.trackCount !== undefined && (
          <span>
            {props.trackCount} {props.trackCount === 1 ? 'track' : 'tracks'}
          </span>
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
