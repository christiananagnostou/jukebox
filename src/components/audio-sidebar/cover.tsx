import { component$ } from '@builder.io/qwik'
import { convertFileSrc } from '@tauri-apps/api/core'

import type { Song } from '~/App'

export default component$<{ song?: Song; thumbnail?: boolean }>((props) => {
  const path = props.song?.visualsPath
  const src = !path
    ? ''
    : props.song?.id.startsWith('jf_') && /^http:\/\/127\.0\.0\.1:\d+\/art\//.test(path)
      ? path
      : convertFileSrc(path)
  return (
    <span class="playback-sleeve" aria-hidden="true">
      <svg viewBox="0 0 100 100" fill="none" stroke="currentColor">
        <circle cx="50" cy="50" r="45" />
        <circle cx="50" cy="50" r="39" />
        <circle cx="50" cy="50" r="33" />
        <circle cx="50" cy="50" r="16" stroke-width="2" />
        <circle cx="50" cy="50" r="4" fill="currentColor" />
      </svg>
      {src && (
        <img
          key={src}
          src={src}
          alt=""
          width={props.thumbnail ? 36 : 288}
          height={props.thumbnail ? 36 : 288}
          decoding="async"
          loading={props.thumbnail ? 'lazy' : 'eager'}
          onError$={(_, image) => (image.hidden = true)}
        />
      )}
    </span>
  )
})
