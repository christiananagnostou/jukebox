import { component$, useComputed$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'

import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { EQUALIZER_PRESETS, equalizerPreset } from '~/services/desktop-equalizer'
import { DEFAULT_VOLUME_PERCENT, playbackSong } from '~/services/playback-view'

import { NextTrack } from '../svg/NextTrack'
import { Pause } from '../svg/Pause'
import { Play } from '../svg/Play'
import { Equalizer, Repeat, Shuffle, Volume, VolumeMuted } from '../svg/PlaybackModeIcons'
import { PrevTrack } from '../svg/PrevTrack'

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

const Timeline = component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const current = useComputed$(() => playbackSong(store.playback.current))
  const slider = useSignal<HTMLInputElement>()
  const scrub = useSignal<{ id: string; seconds: number }>()
  const position = useComputed$(() =>
    scrub.value && scrub.value.id === current.value?.id ? scrub.value.seconds : store.playback.currentTime
  )

  // Capture the range value synchronously, before a playback tick can repaint the slider.
  useVisibleTask$(({ cleanup }) => {
    const input = slider.value!
    const controller = new AbortController()
    const { signal } = controller
    cleanup(() => controller.abort())

    const cancel = () => (scrub.value = undefined)
    const preview = () => {
      if (current.value) scrub.value = { id: current.value.id, seconds: input.valueAsNumber }
    }
    const commit = async () => {
      const request = scrub.value
      if (!current.value || (request && request.id !== current.value.id)) return cancel()
      try {
        await storeActions.seekSong(request?.seconds ?? input.valueAsNumber)
      } finally {
        if (scrub.value === request) cancel()
      }
    }
    input.addEventListener('input', preview, { signal })
    input.addEventListener('change', commit, { signal })
    input.addEventListener('pointercancel', cancel, { signal })
  })

  return (
    <div class="playback-timeline">
      <input
        ref={slider}
        type="range"
        min={0}
        max={Math.max(store.playback.duration, 0)}
        step={0.1}
        value={Math.min(position.value, store.playback.duration || 0)}
        disabled={!current.value || store.playback.duration <= 0}
        aria-label="Playback position"
        class="playback-range w-full"
        aria-valuetext={`${formatSeconds(position.value)} of ${formatSeconds(store.playback.duration)}`}
        style={`--range-progress: ${store.playback.duration > 0 ? Math.min(100, (position.value / store.playback.duration) * 100) : 0}%`}
      />

      <div class="playback-times">
        <span>{formatSeconds(position.value)}</span>
        <span>{formatSeconds(store.playback.duration)}</span>
      </div>
    </div>
  )
})

export default component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  return (
    <div class="playback-controls">
      <Timeline />
      <div class="playback-transport" aria-label="Playback controls">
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
        {!store.playback.current ? (
          <button
            class={PRIMARY_BUTTON_CLASS}
            onClick$={store.playback.issue ? storeActions.retryPlayback : storeActions.nextSong}
            aria-label={store.playback.issue ? 'Retry playback' : 'Play queued track'}
            title={store.playback.issue ? 'Retry playback' : 'Play queued track'}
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

      <div class="playback-volume">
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
          onInput$={(_, element) => storeActions.setVolumePercent(Number(element.value), 'preview')}
          onChange$={(_, element) => storeActions.setVolumePercent(Number(element.value), 'flush')}
          onBlur$={(_, element) => storeActions.setVolumePercent(Number(element.value), 'flush')}
          onPointerCancel$={(_, element) => storeActions.setVolumePercent(Number(element.value), 'flush')}
        />
        <button
          type="button"
          class={`${VOLUME_BUTTON_CLASS} font-mono text-[11px] tabular-nums`}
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
        <p role="status" class="pb-2 text-xs text-[var(--app-text-muted)]">
          {store.equalizer.message}
        </p>
      )}
    </div>
  )
})
