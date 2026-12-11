import { component$, useComputed$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { ArtistCredits } from '~/components/library/ArtistCredits'
import MetadataLink from '~/components/library/MetadataLink'
import { TrackSourceIcon } from '~/components/library/MusicSourceIcon'
import { usePlaybackFavorite } from '~/hooks/usePlaybackFavorite'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { jellyfinBrowseCache } from '~/services/jellyfin'
import {
  artistCredits,
  jellyfinDestination,
  libraryDestinationHref,
  trackMetadataDestinations,
} from '~/services/library-destination'
import { playbackReasons, recoveryLink } from '~/services/playback-issue'
import { playbackSong, playbackTrackStatus, playbackTrackTitle } from '~/services/playback-view'

import { ArtworkSize } from '../svg/PlaybackModeIcons'
import { Star0 } from '../svg/Star0'
import { Star1 } from '../svg/Star1'
import { Star2 } from '../svg/Star2'
import { WarningIcon } from '../svg/WarningIcon'
import Controls from './controls'
import Cover from './cover'
import PlaybackLink from './playback-link'

const COMPACT_KEY = 'jukebox.player.compact'

export default component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const selection = useComputed$(() => store.playback.current)
  const current = useComputed$(() => playbackSong(selection.value))
  const issue = useComputed$(() => store.playback.issue)
  const link = useComputed$(() => issue.value && recoveryLink(issue.value.reason))
  const compact = useSignal(false)
  useVisibleTask$(() => {
    try {
      compact.value = localStorage.getItem(COMPACT_KEY) === 'true'
    } catch {
      // The layout can still be changed for this session.
    }
  })
  const { favorite, saving, next, cycle, error: favoriteError } = usePlaybackFavorite(current)
  const favoriteLabel = useComputed$(() => {
    const value = favorite.value
    if (value.state === 'ready') return `Set favorite rating to ${next.value}`
    if (value.state === 'loading') return 'Loading favorite rating'
    return value.state === 'retry' ? 'Retry favorite rating' : value.message
  })
  const destinations = useComputed$(() => (current.value ? trackMetadataDestinations(current.value) : {}))
  useVisibleTask$(({ track, cleanup }) => {
    const album = jellyfinDestination(
      'album',
      track(() => current.value?.jellyfinAlbumId)
    )
    const artist = jellyfinDestination(
      'artist',
      track(() => current.value?.jellyfinArtists?.[0]?.id)
    )
    if (!album && !artist) return
    const timer = setTimeout(() => {
      if (album) void jellyfinBrowseCache.prefetch(album)
      if (artist) void jellyfinBrowseCache.prefetch(artist)
    }, 200)
    cleanup(() => clearTimeout(timer))
  })
  const rating = favorite.value.state === 'ready' ? favorite.value.rating : undefined
  const sizeLabel = compact.value ? 'Expand artwork' : 'Use compact player'
  return (
    <section aria-label="Now playing" class="playback-player" data-compact={compact.value ? 'true' : 'false'}>
      <header class="playback-header">
        <span>Now playing</span>
        <button
          type="button"
          class="playback-interactive"
          aria-label={sizeLabel}
          title={sizeLabel}
          onClick$={() => {
            compact.value = !compact.value
            try {
              localStorage.setItem(COMPACT_KEY, String(compact.value))
            } catch {
              // Storage may be disabled.
            }
          }}
        >
          <ArtworkSize compact={compact.value} />
        </button>
        <div class="playback-origin">{selection.value && <TrackSourceIcon id={selection.value.id} />}</div>
        <button
          type="button"
          class="playback-interactive playback-rating"
          disabled={saving.value || favorite.value.state === 'loading' || favorite.value.state === 'blocked'}
          aria-label={favoriteLabel.value}
          title={rating === undefined ? favoriteLabel.value : `Jukebox favorite rating: ${rating}`}
          onClick$={cycle}
        >
          {rating === 1 ? <Star1 /> : rating === 2 ? <Star2 /> : <Star0 />}
        </button>
      </header>
      <div class="playback-record">
        <div class="playback-cover">
          {current.value && destinations.value.album ? (
            <MetadataLink
              destination={destinations.value.album}
              ariaLabel={`Open album ${current.value.album}`}
              title={`Open ${current.value.album}`}
              class="playback-artwork-link"
            >
              <Cover song={current.value} />
            </MetadataLink>
          ) : (
            <Cover song={current.value} />
          )}
        </div>
        <div class="playback-caption">
          <h2 class="playback-track-title" title={current.value?.title}>
            {current.value && destinations.value.album ? (
              <PlaybackLink
                class="playback-title-link"
                href={libraryDestinationHref(destinations.value.album)}
                title={`Open ${current.value.album}`}
              >
                {current.value.title}
              </PlaybackLink>
            ) : selection.value ? (
              (issue.value?.trackId === selection.value.id && issue.value.title) || playbackTrackTitle(selection.value)
            ) : (
              issue.value?.title || 'Nothing playing'
            )}
          </h2>
          {current.value?.artist ? (
            <p class="playback-track-artist truncate" title={current.value.artist}>
              <ArtistCredits credits={artistCredits(current.value)} />
            </p>
          ) : selection.value?.state === 'unavailable' && selection.value.reason === 'signIn' ? (
            <Link href="/settings/library/#jellyfin-heading" class="playback-accent-text text-xs">
              Reconnect Jellyfin
            </Link>
          ) : (
            <p class="playback-track-artist">
              {issue.value && (!selection.value || issue.value.trackId === selection.value.id)
                ? ''
                : selection.value
                  ? playbackTrackStatus(selection.value)
                  : 'Choose a track from your library'}
            </p>
          )}
          {current.value?.album && (
            <p class="playback-track-album truncate" title={current.value.album}>
              {destinations.value.album ? (
                <MetadataLink destination={destinations.value.album}>{current.value.album}</MetadataLink>
              ) : (
                current.value.album
              )}
            </p>
          )}
        </div>
      </div>
      <Controls />
      {(issue.value || store.playback.error) && (
        <div class="playback-notice" role="alert">
          {issue.value?.title && selection.value && issue.value.trackId !== selection.value.id && (
            <span class="playback-failed-title" title={issue.value.title}>
              {issue.value.title}
            </span>
          )}
          <div class="playback-notice-row">
            <WarningIcon />
            <span>{issue.value ? playbackReasons[issue.value.reason] : store.playback.error}</span>
            {link.value ? (
              <Link href={link.value.href}>{link.value.label}</Link>
            ) : (
              issue.value && (
                <button type="button" onClick$={storeActions.retryPlayback}>
                  Try again
                </button>
              )
            )}
          </div>
        </div>
      )}
      {favoriteError.value && (
        <p class="playback-notice" role="status">
          {favoriteError.value}
        </p>
      )}
    </section>
  )
})
