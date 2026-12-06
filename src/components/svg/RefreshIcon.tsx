import { component$ } from '@builder.io/qwik'

export const RefreshIcon = component$<{ done?: boolean }>((props) => (
  <svg
    width="15"
    height="15"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d={props.done ? 'm3 8 3 3 7-7' : 'M13.5 6a5.6 5.6 0 1 0 .1 4M13.5 2.5V6h-3.6'} />
  </svg>
))
