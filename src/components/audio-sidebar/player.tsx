import { component$, useComputed$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'
import { convertFileSrc } from '@tauri-apps/api/core'

import { ArtistCredits } from '~/components/library/ArtistCredits'
import MetadataLink from '~/components/library/MetadataLink'
import { TrackSourceIcon } from '~/components/library/MusicSourceIcon'
import { usePlaybackFavorite } from '~/hooks/usePlaybackFavorite'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { EQUALIZER_PRESETS, equalizerPreset } from '~/services/desktop-equalizer'
import { jellyfinBrowseCache } from '~/services/jellyfin'
import {
  artistCredits,
  jellyfinDestination,
  libraryDestinationHref,
  trackMetadataDestinations,
} from '~/services/library-destination'
import { playbackReasons, recoveryLink } from '~/services/playback-issue'
import { DEFAULT_VOLUME_PERCENT, playbackSong, playbackTrackStatus, playbackTrackTitle } from '~/services/playback-view'

import { MusicNote } from '../svg/MusicNote'
import { NextTrack } from '../svg/NextTrack'
import { Pause } from '../svg/Pause'
import { Play } from '../svg/Play'
import { Equalizer, Repeat, Shuffle, Volume, VolumeMuted } from '../svg/PlaybackModeIcons'
import { PrevTrack } from '../svg/PrevTrack'
import { Star0 } from '../svg/Star0'
import { Star1 } from '../svg/Star1'
import { Star2 } from '../svg/Star2'
import { WarningIcon } from '../svg/WarningIcon'
import PlaybackLink from './playback-link'

const MODE_BUTTON_CLASS =
  'playback-interactive playback-mode-button relative grid h-8 w-8 place-items-center rounded text-lg'
const TRANSPORT_BUTTON_CLASS = 'playback-interactive grid h-10 w-10 place-items-center rounded-full'
const PRIMARY_BUTTON_CLASS = 'playback-primary-button grid h-11 w-11 place-items-center rounded-full'
const VOLUME_BUTTON_CLASS = 'playback-interactive grid h-8 w-8 shrink-0 place-items-center rounded'

function formatSeconds(time: number): string {
  if (!Number.isFinite(time) || time < 0) return '0:00'

  const minutes = Math.floor(time / 60)
  const seconds = Math.floor(time % 60)
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function nextRepeatMode(mode: 'off' | 'one' | 'all'): 'off' | 'one' | 'all' {
  if (mode === 'off') return 'all'
  return mode === 'all' ? 'one' : 'off'
}

function repeatLabel(mode: 'off' | 'one' | 'all'): string {
  if (mode === 'one') return 'Repeat current track'
  if (mode === 'all') return 'Repeat playback context'
  return 'Repeat off'
}

const PlayerArtwork = component$<{ src: string }>(({ src }) => (
  <span class="relative aspect-square w-full grid place-items-center bg-slate-800 text-slate-600">
    <MusicNote height="18%" width="18%" />
    {src && (
      <img
        key={src}
        src={src}
        alt=""
        width={240}
        height={240}
        decoding="async"
        class="absolute inset-0 aspect-square w-full object-contain"
        onError$={(_, image) => (image.hidden = true)}
      />
    )}
  </span>
))

export default component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const selection = useComputed$(() => store.playback.current)
  const current = useComputed$(() => playbackSong(selection.value))
  const issue = useComputed$(() => store.playback.issue)
  const link = useComputed$(() => issue.value && recoveryLink(issue.value.reason))
  const scrub = useSignal<{ id: string; seconds: number }>()
  const position = useComputed$(() =>
    scrub.value && scrub.value.id === current.value?.id ? scrub.value.seconds : store.playback.currentTime
  )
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
  const albumArt = useComputed$(() => {
    const visualsPath = current.value?.visualsPath
    if (current.value?.id.startsWith('jf_') && /^http:\/\/127\.0\.0\.1:\d+\/art\//.test(visualsPath || ''))
      return visualsPath || ''
    return visualsPath ? convertFileSrc(visualsPath) : ''
  })

  const rating = favorite.value.state === 'ready' ? favorite.value.rating : undefined

  return (
    <section aria-label="Now playing" class="border-b border-slate-700/80">
      <div class="flex items-center justify-end gap-1 px-4 pb-2 pt-3">
        {selection.value && <TrackSourceIcon id={selection.value.id} />}
        <button
          type="button"
          class="playback-interactive grid h-8 w-8 place-items-center rounded text-lg"
          disabled={saving.value || favorite.value.state === 'loading' || favorite.value.state === 'blocked'}
          aria-label={favoriteLabel.value}
          title={rating === undefined ? favoriteLabel.value : `Jukebox favorite rating: ${rating}`}
          onClick$={cycle}
        >
          {rating === 1 ? <Star1 /> : rating === 2 ? <Star2 /> : <Star0 />}
        </button>
      </div>

      <div class="playback-record px-4">
        {current.value && destinations.value.album ? (
          <MetadataLink
            destination={destinations.value.album}
            ariaLabel={`Open album ${current.value.album}`}
            title={`Open ${current.value.album}`}
            class="playback-artwork-link mx-auto block max-w-[240px] overflow-hidden rounded-sm bg-slate-900 shadow-[0_14px_32px_rgba(0,0,0,0.22)]"
          >
            <PlayerArtwork src={albumArt.value} />
          </MetadataLink>
        ) : (
          <div class="mx-auto max-w-[240px] overflow-hidden rounded-sm bg-slate-900 shadow-[0_14px_32px_rgba(0,0,0,0.22)]">
            <PlayerArtwork src={albumArt.value} />
          </div>
        )}

        <div class="min-w-0 pb-1 pt-4 text-center">
          <h2
            class="playback-track-title truncate text-base font-semibold leading-6 text-slate-100"
            title={current.value?.title}
          >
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
            <p class="playback-track-artist truncate text-xs leading-5 text-slate-400" title={current.value.artist}>
              <ArtistCredits credits={artistCredits(current.value)} />
            </p>
          ) : selection.value?.state === 'unavailable' && selection.value.reason === 'signIn' ? (
            <Link href="/settings/library/#jellyfin-heading" class="playback-accent-text text-xs">
              Reconnect Jellyfin
            </Link>
          ) : (
            <p class="text-xs leading-5 text-slate-400">
              {issue.value && (!selection.value || issue.value.trackId === selection.value.id)
                ? ''
                : selection.value
                  ? playbackTrackStatus(selection.value)
                  : 'Choose a track from your library'}
            </p>
          )}
          {current.value?.album && (
            <p class="playback-track-album truncate text-[11px] leading-4 text-slate-500" title={current.value.album}>
              {destinations.value.album ? (
                <MetadataLink destination={destinations.value.album}>{current.value.album}</MetadataLink>
              ) : (
                current.value.album
              )}
            </p>
          )}
        </div>

        <input
          type="range"
          min={0}
          max={Math.max(store.playback.duration, 0)}
          step={0.1}
          value={Math.min(position.value, store.playback.duration || 0)}
          disabled={!current.value || store.playback.duration <= 0}
          aria-label="Playback position"
          class="playback-range mt-2 w-full"
          style={`--range-progress: ${store.playback.duration > 0 ? Math.min(100, (position.value / store.playback.duration) * 100) : 0}%`}
          onInput$={(_, element) => {
            if (current.value) scrub.value = { id: current.value.id, seconds: Number(element.value) }
          }}
          onPointerCancel$={() => (scrub.value = undefined)}
          onChange$={async (_, element) => {
            const request = scrub.value
            if (!current.value || (request && request.id !== current.value.id)) {
              scrub.value = undefined
              return
            }
            try {
              await storeActions.seekSong(Number(element.value))
            } finally {
              if (scrub.value === request) scrub.value = undefined
            }
          }}
        />

        <div class="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-slate-500">
          <span>{formatSeconds(position.value)}</span>
          <span>{formatSeconds(store.playback.duration)}</span>
        </div>

        <div class="mt-1 grid grid-cols-[1fr_auto_auto_auto_1fr] items-center gap-1" aria-label="Playback controls">
          <button
            type="button"
            class={`${MODE_BUTTON_CLASS} justify-self-start`}
            data-active={store.playback.shuffleEnabled ? 'true' : 'false'}
            aria-label={store.playback.shuffleEnabled ? 'Turn shuffle off' : 'Turn shuffle on'}
            aria-pressed={store.playback.shuffleEnabled}
            title={store.playback.shuffleEnabled ? 'Shuffle on' : 'Shuffle off'}
            onClick$={() => storeActions.setShuffleEnabled(!store.playback.shuffleEnabled)}
          >
            <Shuffle />
          </button>
          <button
            class={TRANSPORT_BUTTON_CLASS}
            onClick$={storeActions.prevSong}
            aria-label="Previous track"
            title="Previous track"
          >
            <PrevTrack />
          </button>
          {!selection.value ? (
            <button
              class={PRIMARY_BUTTON_CLASS}
              onClick$={issue.value ? storeActions.retryPlayback : storeActions.nextSong}
              aria-label={issue.value ? 'Retry playback' : 'Play queued track'}
              title={issue.value ? 'Retry playback' : 'Play queued track'}
            >
              <Play />
            </button>
          ) : store.playback.isPaused ? (
            <button class={PRIMARY_BUTTON_CLASS} onClick$={storeActions.resumeSong} aria-label="Play" title="Play">
              <Play />
            </button>
          ) : (
            <button class={PRIMARY_BUTTON_CLASS} onClick$={storeActions.pauseSong} aria-label="Pause" title="Pause">
              <Pause />
            </button>
          )}
          <button
            class={TRANSPORT_BUTTON_CLASS}
            onClick$={storeActions.nextSong}
            aria-label="Next track"
            title="Next track"
          >
            <NextTrack />
          </button>
          <button
            type="button"
            class={`${MODE_BUTTON_CLASS} justify-self-end`}
            data-active={store.playback.repeatMode !== 'off' ? 'true' : 'false'}
            aria-label={`${repeatLabel(store.playback.repeatMode)}. Change mode.`}
            title={repeatLabel(store.playback.repeatMode)}
            onClick$={() => storeActions.setRepeatMode(nextRepeatMode(store.playback.repeatMode))}
          >
            <Repeat />
            {store.playback.repeatMode === 'one' && (
              <span aria-hidden="true" class="absolute bottom-0.5 right-0.5 text-[8px] font-bold">
                1
              </span>
            )}
          </button>
        </div>

        <div class="mb-3 mt-2 flex items-center gap-2">
          <button
            type="button"
            class={`${VOLUME_BUTTON_CLASS} text-base`}
            aria-label={store.playback.muted ? 'Unmute' : 'Mute'}
            aria-pressed={store.playback.muted}
            title={store.playback.muted ? 'Unmute' : 'Mute'}
            onClick$={() => storeActions.setMuted(!store.playback.muted)}
          >
            {store.playback.muted || store.playback.volumePercent === 0 ? <VolumeMuted /> : <Volume />}
          </button>
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={store.playback.volumePercent}
            aria-label="Volume"
            aria-valuetext={`${store.playback.volumePercent} percent${store.playback.muted ? ', muted' : ''}`}
            class="playback-range min-w-0 flex-1"
            data-muted={store.playback.muted ? 'true' : 'false'}
            style={`--range-progress: ${store.playback.volumePercent}%`}
            onInput$={(_, element) => storeActions.setVolumePercent(Number(element.value))}
          />
          <button
            type="button"
            class={`${VOLUME_BUTTON_CLASS} font-mono text-[10px] tabular-nums text-slate-500`}
            aria-label={`Reset volume to ${DEFAULT_VOLUME_PERCENT} percent`}
            title={`Reset volume to ${DEFAULT_VOLUME_PERCENT}%`}
            onClick$={() => storeActions.setVolumePercent(DEFAULT_VOLUME_PERCENT)}
          >
            {store.playback.volumePercent}
          </button>
          <label
            class={`${VOLUME_BUTTON_CLASS} playback-mode-button relative text-base`}
            data-active={store.equalizer.preset !== 'off' ? 'true' : 'false'}
            title={`Equalizer · ${EQUALIZER_PRESETS[store.equalizer.preset].label}`}
          >
            <Equalizer />
            <select
              aria-label="Equalizer preset"
              class="absolute inset-0 h-full w-full cursor-pointer opacity-0 [color-scheme:dark]"
              value={store.equalizer.preset}
              onChange$={(_, element) => storeActions.setEqualizerPreset(equalizerPreset(element.value))}
            >
              {Object.entries(EQUALIZER_PRESETS).map(([value, preset]) => (
                <option key={value} value={value}>
                  {preset.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {store.equalizer.message && (
          <p role="status" class="mb-2 text-xs text-[var(--app-text-muted)]">
            {store.equalizer.message}
          </p>
        )}
      </div>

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

      {current.value && (
        <details class="group border-t border-slate-800 text-xs">
          <summary class="playback-details-summary playback-interactive flex cursor-pointer list-none items-center justify-between px-4 py-3">
            <span>
              <span class="group-open:hidden">Show track details</span>
              <span class="hidden group-open:inline">Hide track details</span>
            </span>
            <span class="playback-details-chevron" aria-hidden="true">
              ›
            </span>
          </summary>
          <dl class="grid grid-cols-2 gap-x-3 gap-y-2 px-4 pb-4 pt-1">
            <div>
              <dt class="text-[10px] uppercase tracking-wide text-slate-600">Track</dt>
              <dd class="mt-1 truncate text-slate-300">
                {current.value.trackNumber || '-'}
                {current.value.trackTotal ? ` of ${current.value.trackTotal}` : ''}
              </dd>
            </div>
            <div>
              <dt class="text-[10px] uppercase tracking-wide text-slate-600">Year</dt>
              <dd class="mt-1 truncate text-slate-300">{current.value.date || '-'}</dd>
            </div>
            <div>
              <dt class="text-[10px] uppercase tracking-wide text-slate-600">Codec</dt>
              <dd class="mt-1 truncate text-slate-300">{current.value.codec || '-'}</dd>
            </div>
            <div>
              <dt class="text-[10px] uppercase tracking-wide text-slate-600">Sample rate</dt>
              <dd class="mt-1 truncate text-slate-300">{current.value.sampleRate || '-'}</dd>
            </div>
          </dl>
        </details>
      )}
    </section>
  )
})
