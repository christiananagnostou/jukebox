import { parseJellyfinId } from '~/jellyfin/identity.js'
import type { MusicSource } from '~/services/music-sources'
import { NavigationIcon } from '~/components/svg/NavigationIcon'

const SOURCE_ICONS = {
  local: { name: 'folder', label: 'On this device' },
  jellyfin: { name: 'jellyfin', label: 'Jellyfin' },
} as const satisfies Record<MusicSource['kind'], { name: 'folder' | 'jellyfin'; label: string }>

export function MusicSourceIcon({ kind }: { kind: MusicSource['kind'] }) {
  const { name, label } = SOURCE_ICONS[kind]
  return (
    <span class="music-source-icon" role="img" aria-label={label} title={label} data-source={kind}>
      <NavigationIcon name={name} />
    </span>
  )
}

export function TrackSourceIcon({ id }: { id: string }) {
  return <MusicSourceIcon kind={parseJellyfinId(id) ? 'jellyfin' : 'local'} />
}
