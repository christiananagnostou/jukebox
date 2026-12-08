import type { Song } from '~/App'

import { jellyfinHealth } from './jellyfin'
import { invoke } from './native-command'
import { healthFailure, PlaybackFailure, type PlaybackReason } from './playback-issue'

export async function authorizePlaybackSource(song: Pick<Song, 'id'>): Promise<string> {
  try {
    return await invoke<string>('authorize_playback_asset', { trackId: song.id })
  } catch (error) {
    if (error === 'folder_access') throw new PlaybackFailure('folder')
    if (error === 'file_missing') throw new PlaybackFailure('file')
    if (error === 'track_unavailable') throw new PlaybackFailure('unavailable')
    throw error
  }
}

export async function remotePlaybackFailure(streamId?: string): Promise<PlaybackReason | undefined> {
  const code = streamId && (await invoke<string | null>('take_playback_stream_error', { streamId }).catch(() => null))
  switch (code) {
    case 'item_missing':
      return 'missing'
    case 'access_denied':
      return 'denied'
    case 'expired':
    case 'disconnected':
      await jellyfinHealth.check(true)
      return 'signIn'
    default:
      return healthFailure(await jellyfinHealth.check(true))
  }
}
