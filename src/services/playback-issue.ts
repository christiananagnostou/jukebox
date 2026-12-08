import type { PlaybackTrackView } from '~/App'
import { parseJellyfinId } from '~/jellyfin/model'

import type { JellyfinHealth } from './jellyfin-health'

export const playbackReasons = {
  playback: 'This track could not be played',
  folder: 'Music folder unavailable',
  file: 'Music file missing',
  unavailable: 'Track unavailable in library',
  unreachable: 'Jellyfin unreachable',
  signIn: 'Jellyfin sign-in required',
  denied: 'Track access denied',
  missing: 'Track missing from Jellyfin',
  interrupted: 'Jellyfin playback interrupted',
  timeout: 'Track took too long to start',
} as const

export type PlaybackReason = keyof typeof playbackReasons
export interface PlaybackIssue {
  reason: PlaybackReason
  trackId: string
  title?: string
}

export function recoveryLink(reason: PlaybackReason) {
  if (reason === 'folder' || reason === 'file' || reason === 'unavailable')
    return { href: '/settings/library/#music-folders-heading', label: 'Music folders' }
  if (reason === 'signIn') return { href: '/settings/library/#jellyfin-heading', label: 'Sign in' }
}

export class PlaybackFailure extends Error {
  constructor(readonly reason: PlaybackReason) {
    super(playbackReasons[reason])
  }
}

export function healthFailure(health: JellyfinHealth): PlaybackReason | undefined {
  if (health === 'unreachable') return 'unreachable'
  if (health === 'expired') return 'signIn'
  if (health === 'denied') return 'denied'
}

export function metadataFailure(track: PlaybackTrackView): PlaybackReason {
  if (track.state !== 'unavailable') return 'playback'
  if (!parseJellyfinId(track.id)) return 'unavailable'
  return track.reason
}
