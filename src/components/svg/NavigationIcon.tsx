import type { NavigationIconName } from '~/services/app-commands'

type IconName =
  | 'crates'
  | 'radio'
  | 'rewind'
  | NavigationIconName
  | 'chevron'
  | 'privacy'
  | 'window'
  | 'copy'
  | 'clock'
  | 'check'
  | 'phone'
  | 'plus'

const paths: Record<Exclude<IconName, 'jellyfin'>, string[]> = {
  crates: ['M2 3h3v10H2zM7.5 3v10M10 3l2.5-.5 2 10-2.5.5z'],
  radio: [
    'M9 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0M5 5a4.25 4.25 0 0 0 0 6M11 5a4.25 4.25 0 0 1 0 6M3 3a7 7 0 0 0 0 10M13 3a7 7 0 0 1 0 10',
  ],
  rewind: ['M2 7a6 6 0 1 1 1.5 5M2 3v4h4M8 5v3l2 1'],
  chevron: ['m6 3.5 4.5 4.5L6 12.5'],
  privacy: ['M8 1.5 14 4v3c0 3.6-2.8 6.2-6 7.5C4.8 13.2 2 10.6 2 7V4Z', 'm5.4 7.8 1.8 1.9 3.5-3.6'],
  window: ['M2 2.5h12v11H2Z', 'M2 6h12M4 4.25h.1m1.8 0H6'],
  copy: ['M5.5 5.5H14V14H5.5ZM10.5 3V2H2v8.5h1'],
  clock: ['M14 8a6 6 0 1 1-12 0 6 6 0 1 1 12 0Z', 'M8 4.5V8l2.5 1.5'],
  check: ['m2.5 8 3.5 3.5 7.5-7.5'],
  phone: ['M5 1.5h6a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Z', 'M7 12h2'],
  plus: ['M8 2.75v10.5M2.75 8h10.5'],
  album: ['M5 4.5h10v11H5z', 'M8 4.5V2.75h9.25V13H15'],
  artist: [
    'M8 8.25a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5Z',
    'M2.75 15.25c.4-3.1 2.15-4.65 5.25-4.65s4.85 1.55 5.25 4.65',
  ],
  folder: ['M2.25 4.75h5l1.4 1.5h7.1v8.5H2.25z'],
  import: ['M8 2.5v8', 'm5.25 7.75 2.75 2.75 2.75-2.75', 'M2.5 13.5v2h11v-2'],
  keyboard: ['M2 4.25h12v8.5H2z', 'M4 7h.01M6.5 7h.01M9 7h.01M11.5 7h.01', 'M4.5 10h7'],
  listen: ['M3 9.25v-1.5a5 5 0 0 1 10 0v1.5', 'M3 9.25h2v4.5H3zM11 9.25h2v4.5h-2z'],
  playlist: ['M3 4h7M3 7.5h7M3 11h5', 'M12 8.5v5.25', 'M12 13.75a1.75 1.75 0 1 1-1.75-1.75H12'],
  remote: ['M3.25 11.75h9.5v2h-9.5z', 'M5 11.75V9a3 3 0 0 1 6 0v2.75', 'M8 5.75V2.5', 'm6.25 4.25 1.75-1.75 1.75 1.75'],
  settings: [
    'M6.75 1.5 9.25 1.5 9.65 3.25 10.8 3.75 12.15 2.85 13.15 3.85 12.25 5.2 12.75 6.35 14.5 6.75 14.5 9.25 12.75 9.65 12.25 10.8 13.15 12.15 12.15 13.15 10.8 12.25 9.65 12.75 9.25 14.5 6.75 14.5 6.35 12.75 5.2 12.25 3.85 13.15 2.85 12.15 3.75 10.8 3.25 9.65 1.5 9.25 1.5 6.75 3.25 6.35 3.75 5.2 2.85 3.85 3.85 2.85 5.2 3.75 6.35 3.25Z',
    'M10.2 8a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0Z',
  ],
  songs: [
    'M6.25 11.75v-7l7-1.75v7M6.25 6.5l7-1.75',
    'M6.25 11.75a2 1.5 0 1 0-4 0 2 1.5 0 0 0 4 0ZM13.25 10a2 1.5 0 1 0-4 0 2 1.5 0 0 0 4 0Z',
  ],
}

export const NavigationIcon = ({ name }: { name: IconName }) =>
  name === 'jellyfin' ? (
    <img alt="" aria-hidden="true" src="/jellyfin-icon.svg" width={16} height={16} />
  ) : (
    <svg
      aria-hidden="true"
      fill="none"
      height="16"
      viewBox="0 0 16 16"
      width="16"
      stroke="currentColor"
      stroke-linecap="round"
      stroke-linejoin="round"
      stroke-width="1.25"
    >
      {paths[name].map((path) => (
        <path d={path} key={path} />
      ))}
    </svg>
  )
