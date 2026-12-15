import { component$, useContext, useSignal } from '@builder.io/qwik'

import { VolumeControls } from '~/components/audio-sidebar/controls'
import { SettingsShell } from '~/components/settings/SettingsShell'
import { EqualizerSelect } from '~/components/Shared/EqualizerSelect'
import { Switch } from '~/components/Shared/Switch'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { toggleCompactPlayer } from '~/services/desktop-preferences'

import { StoreActionsContext, StoreContext } from '../../layout'

export default component$(() => {
  const store = useContext(StoreContext)
  const actions = useContext(StoreActionsContext)
  const error = useSignal('')
  return (
    <SettingsShell title="Playback">
      <section class="settings-control-group" aria-label="Playback preferences">
        <div class="settings-control-row">
          <div>
            <h2>
              <NavigationIcon name="listen" />
              Equalizer
            </h2>
            <p>Change the sound without interrupting playback.</p>
          </div>
          <EqualizerSelect label="Playback equalizer" class="settings-select" />
        </div>
        {store.equalizer.message && <p role="status">{store.equalizer.message}</p>}
        <div class="settings-control-row">
          <div>
            <h2>Volume</h2>
            <p>Click the number to reset the volume.</p>
          </div>
          <div class="settings-volume">
            <VolumeControls />
          </div>
        </div>
        <div class="settings-control-row">
          <div>
            <h2>Compact player</h2>
            <p>Use smaller artwork to leave more room for the queue.</p>
          </div>
          <Switch
            label="Compact player"
            checked={store.compactPlayer}
            onToggle$={() => {
              error.value = toggleCompactPlayer(store) ? '' : 'Player size changed for this session only.'
            }}
          />
        </div>
        <div class="settings-control-row">
          <div>
            <h2>Shuffle</h2>
            <p>Play the current selection in random order.</p>
          </div>
          <Switch
            label="Shuffle"
            checked={store.playback.shuffleEnabled}
            onToggle$={async () => {
              try {
                error.value = ''
                await actions.setShuffleEnabled(!store.playback.shuffleEnabled)
              } catch {
                error.value = 'Could not change shuffle. Try again.'
              }
            }}
          />
        </div>
        <div class="settings-control-row">
          <div>
            <h2>Repeat</h2>
            <p>Choose what happens at the end of a track or selection.</p>
          </div>
          <select
            aria-label="Repeat"
            class="settings-select"
            value={store.playback.repeatMode}
            onChange$={async (_, el) => {
              const value = el.value
              if (value !== 'off' && value !== 'all' && value !== 'one') return
              try {
                error.value = ''
                await actions.setRepeatMode(value)
              } catch {
                el.value = store.playback.repeatMode
                error.value = 'Could not change repeat. Try again.'
              }
            }}
          >
            <option value="off">Off</option>
            <option value="one">One track</option>
            <option value="all">Selection</option>
          </select>
        </div>
        {error.value && (
          <p role="alert" class="settings-message" data-tone="error">
            {error.value}
          </p>
        )}
      </section>
    </SettingsShell>
  )
})

export const head = { title: 'Playback · Jukebox' }
