import { component$, useContext } from '@builder.io/qwik'

import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { EQUALIZER_PRESETS, equalizerPreset } from '~/services/desktop-equalizer'

export const EqualizerSelect = component$((props: { label: string; class: string }) => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  return (
    <select
      aria-label={props.label}
      class={props.class}
      value={store.equalizer.preset}
      onChange$={(_, element) => storeActions.setEqualizerPreset(equalizerPreset(element.value))}
    >
      {Object.entries(EQUALIZER_PRESETS).map(([value, preset]) => (
        <option key={value} value={value}>
          {preset.label}
        </option>
      ))}
    </select>
  )
})
