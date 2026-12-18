import { $, component$, useComputed$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { EqualizerSelect } from '~/components/Shared/EqualizerSelect'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { useControlPopover } from '~/hooks/useControlPopover'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { EQUALIZER_PRESETS } from '~/services/desktop-equalizer'
import { chooseDevice } from '~/services/playback-devices'
import { DEFAULT_VOLUME_PERCENT, playbackSong } from '~/services/playback-view'
import { getErrorMessage } from '~/utils/Errors'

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

const Devices = component$(() => {
  const store = useContext(StoreContext)
  const { id, trigger, panel } = useControlPopover('left')
  const busy = useSignal(false)
  const error = useSignal('')
  const devices = store.devices?.devices ?? []
  const output = store.devices?.output
  const selected = output?.selected
  const active = devices.find((device) => device.id === selected)
  const select = $(async (device: string, destination: 'phone' | 'desktop') => {
    if (busy.value) return
    busy.value = true
    error.value = ''
    try {
      await chooseDevice(device, destination)
      panel.value?.hidePopover()
    } catch (e) {
      error.value = getErrorMessage(e) || 'Open Jukebox on your iPhone.'
    } finally {
      busy.value = false
    }
  })
  return (
    <>
      <button
        type="button"
        ref={trigger}
        popovertarget={id}
        aria-haspopup="dialog"
        aria-label="Playback devices"
        class={VOLUME_BUTTON_CLASS + ' playback-device-button'}
        title={'Playback devices · ' + (active?.name ?? 'This computer')}
        data-active={!!selected}
        aria-busy={!!output?.pending || busy.value}
        onClick$={() => {
          error.value = ''
        }}
      >
        <NavigationIcon name="remote" />
      </button>
      <div id={id} ref={panel} popover="auto" role="dialog" aria-label="Playback devices" class="playback-device-menu">
        <button
          type="button"
          aria-pressed={!selected}
          disabled={busy.value || !!output?.pending}
          onClick$={() => (selected ? select(selected, 'desktop') : panel.value?.hidePopover())}
        >
          <NavigationIcon name="computer" />
          <span>This computer</span>
          {!selected && <NavigationIcon name="check" />}
        </button>
        {devices.map((phone) => {
          const chosen = phone.id === selected
          const online = output?.online.includes(phone.id)
          return (
            <button
              key={phone.id}
              type="button"
              aria-pressed={chosen}
              disabled={!online || busy.value || !!output?.pending}
              onClick$={() => (chosen ? panel.value?.hidePopover() : select(phone.id, 'phone'))}
            >
              <NavigationIcon name="phone" />
              <span class="truncate">
                {phone.name}
                {!online && <small>Open Jukebox on iPhone</small>}
              </span>
              {chosen && <NavigationIcon name="check" />}
            </button>
          )
        })}
        {error.value && <p role="alert">{error.value}</p>}
        <Link href="/remote/" onClick$={() => panel.value?.hidePopover()}>
          <NavigationIcon name={devices.length ? 'settings' : 'plus'} />
          {devices.length ? 'Manage devices' : 'Pair iPhone'}
        </Link>
      </div>
      {(selected || output?.pending) && (
        <span class="playback-output truncate" role="status">
          {output?.pending ? 'Waiting for iPhone…' : output?.current ? active?.name : 'iPhone offline'}
        </span>
      )}
    </>
  )
})

export const VolumeControls = component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  return (
    <>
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
        class={`${VOLUME_BUTTON_CLASS} font-mono text-caption tabular-nums`}
        aria-label={`Reset volume to ${DEFAULT_VOLUME_PERCENT} percent`}
        title={`Reset volume to ${DEFAULT_VOLUME_PERCENT}%`}
        onClick$={() => storeActions.setVolumePercent(DEFAULT_VOLUME_PERCENT)}
      >
        {store.playback.volumePercent}
      </button>
    </>
  )
})

const Timeline = component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const currentId = useComputed$(
    () => playbackSong(store.playback.current)?.id ?? store.devices?.output.current?.itemId
  )
  const slider = useSignal<HTMLInputElement>()
  const scrub = useSignal<{ id: string; seconds: number }>()
  const position = useComputed$(() =>
    scrub.value && scrub.value.id === currentId.value ? scrub.value.seconds : store.playback.currentTime
  )

  // Capture the range value synchronously, before a playback tick can repaint the slider.
  useVisibleTask$(({ cleanup }) => {
    const input = slider.value!
    const controller = new AbortController()
    const { signal } = controller
    cleanup(() => controller.abort())

    const cancel = () => (scrub.value = undefined)
    const preview = () => {
      if (currentId.value) scrub.value = { id: currentId.value, seconds: input.valueAsNumber }
    }
    const commit = async () => {
      const request = scrub.value
      if (!currentId.value || (request && request.id !== currentId.value)) return cancel()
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
        disabled={!currentId.value || store.playback.duration <= 0}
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
          disabled={!!store.devices?.output.selected}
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
        {!store.playback.current && !store.devices?.output.current?.itemId ? (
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
          disabled={!!store.devices?.output.selected}
          data-active={store.playback.repeatMode !== 'off' ? 'true' : 'false'}
          aria-label={`${repeatLabel(store.playback.repeatMode)}. Change mode.`}
          title={repeatLabel(store.playback.repeatMode)}
          onClick$={() => storeActions.setRepeatMode(nextRepeatMode(store.playback.repeatMode))}
        >
          <Repeat />
          {store.playback.repeatMode === 'one' && (
            <span aria-hidden="true" class="absolute bottom-0.5 right-0.5 text-micro font-bold">
              1
            </span>
          )}
        </button>
      </div>

      <div class="playback-volume">
        <Devices />
        {!store.devices?.output.selected && !store.devices?.output.pending && (
          <>
            <VolumeControls />
            <label
              class={`${VOLUME_BUTTON_CLASS} playback-mode-button relative text-base`}
              data-active={store.equalizer.preset !== 'off' ? 'true' : 'false'}
              title={`Equalizer · ${EQUALIZER_PRESETS[store.equalizer.preset].label}`}
            >
              <Equalizer />
              <EqualizerSelect
                label="Equalizer preset"
                class="absolute inset-0 h-full w-full cursor-pointer opacity-0 [color-scheme:dark]"
              />
            </label>
          </>
        )}
      </div>
      {store.devices?.output.error && (
        <p role="alert" class="playback-device-error">
          {store.devices.output.error}
        </p>
      )}
      {!store.devices?.output.selected && store.equalizer.message && (
        <p role="status" class="pb-2 text-xs text-[var(--app-text-muted)]">
          {store.equalizer.message}
        </p>
      )}
    </div>
  )
})
