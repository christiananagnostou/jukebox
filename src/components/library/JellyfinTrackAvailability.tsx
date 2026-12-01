import { component$, useContext, type QRL } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import type { PlaybackTrackView } from '~/App'
import { StoreContext } from '~/routes/layout'
import { playbackTrackStatus } from '~/services/playback-view'

export const JellyfinTrackAvailability = component$(
  ({ track, onRetry$ }: { track?: PlaybackTrackView; onRetry$: QRL<() => Promise<void>> }) => {
    const store = useContext(StoreContext)
    const reason = track?.state === 'unavailable' ? track.reason : undefined
    return (
      <span class="flex min-w-0 flex-col text-xs" title={track ? playbackTrackStatus(track) : undefined}>
        <span class="truncate text-slate-400">Jellyfin</span>
        {reason === 'signIn' ? (
          <Link class="playback-accent-text" href="/settings/library/#jellyfin-heading">
            Reconnect
          </Link>
        ) : reason === 'unreachable' && store.musicSources.jellyfin.state === 'ready' ? (
          <button type="button" class="text-left playback-accent-text" onClick$={onRetry$}>
            Retry
          </button>
        ) : reason ? (
          <span class="truncate text-slate-500">{reason === 'missing' ? 'Missing' : 'Unavailable'}</span>
        ) : null}
      </span>
    )
  }
)
