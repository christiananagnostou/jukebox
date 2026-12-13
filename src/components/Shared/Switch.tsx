export const Switch = (props: {
  label: string
  checked: boolean
  disabled?: boolean
  busy?: boolean
  onToggle$: () => void
}) => (
  <button
    type="button"
    role="switch"
    class="app-switch"
    aria-label={props.label}
    aria-checked={props.checked}
    aria-busy={props.busy}
    disabled={props.busy || props.disabled}
    onClick$={props.onToggle$}
  />
)
