import type { PlaybackTrackView, Song, TrackUnavailableReason } from '~/App'
import { jellyfinSong, parseJellyfinId } from '~/jellyfin/model'
import { jellyfinResolveTracks } from '~/services/jellyfin'
import { resolvePlaybackTracks } from '~/services/library-client'
import { readyPlaybackTrack } from '~/services/playback-view'

type ResolvePlaybackTracks = (trackIds: string[]) => Promise<Song[]>

// Matches the native Jellyfin lookup limit. Local lookup applies its own SQL batch limit.
export const REMOTE_PLAYBACK_BATCH_SIZE = 32

function unavailableReason(error: unknown): TrackUnavailableReason {
  if (typeof error === 'object' && error && 'code' in error) {
    switch (error.code) {
      case 'disconnected':
      case 'expired':
        return 'signIn'
      case 'access_denied':
        return 'denied'
      case 'item_missing':
        return 'missing'
    }
  }
  return 'unreachable'
}

type LookupResult = { state: 'ready'; tracks: Map<string, Song> } | { state: 'failed'; reason: TrackUnavailableReason }

// Entries describe metadata availability. Queue membership and order belong to the native snapshot.
export class PlaybackMetadata {
  private readonly tracks = new Map<string, PlaybackTrackView>()
  private readonly inFlight = new Map<string, Promise<void>>()

  constructor(
    private readonly lookupLocal: ResolvePlaybackTracks = resolvePlaybackTracks,
    private readonly lookupRemote: ResolvePlaybackTracks = async (ids) =>
      (await jellyfinResolveTracks(ids)).map((item) => jellyfinSong(item))
  ) {}

  get(id: string): PlaybackTrackView {
    const track = this.tracks.get(id)
    if (track) return track
    const unresolved = { id, state: 'unresolved' } as const
    this.tracks.set(id, unresolved)
    return unresolved
  }

  remember(songs: Iterable<Song>): void {
    for (const song of songs) {
      this.inFlight.delete(song.id)
      this.tracks.set(song.id, readyPlaybackTrack(song))
    }
  }

  async resolve(ids: Iterable<string>, retry = false): Promise<void> {
    const local: string[] = []
    const remote = new Map<string, string[]>()
    const pending = new Set<Promise<void>>()
    for (const id of new Set(ids)) {
      const existing = this.get(id)
      if (existing.state === 'ready' || (existing.state === 'unavailable' && !retry)) continue
      const request = this.inFlight.get(id)
      if (request) {
        pending.add(request)
        continue
      }

      const reference = parseJellyfinId(id)
      if (reference) {
        const key = `${reference.key}_${reference.library}`
        const group = remote.get(key) ?? []
        if (!remote.has(key)) remote.set(key, group)
        group.push(id)
      } else local.push(id)
    }

    if (local.length) pending.add(this.load(local, this.lookupLocal))
    for (const group of remote.values()) {
      for (let start = 0; start < group.length; start += REMOTE_PLAYBACK_BATCH_SIZE) {
        pending.add(this.load(group.slice(start, start + REMOTE_PLAYBACK_BATCH_SIZE), this.lookupRemote))
      }
    }
    await Promise.all(pending)
  }

  retain(ids: ReadonlySet<string>): void {
    for (const id of this.tracks.keys()) if (!ids.has(id)) this.tracks.delete(id)
    for (const id of this.inFlight.keys()) if (!ids.has(id)) this.inFlight.delete(id)
  }

  clearRemote(reason?: TrackUnavailableReason): void {
    for (const id of new Set([...this.tracks.keys(), ...this.inFlight.keys()])) {
      if (!parseJellyfinId(id)) continue
      this.inFlight.delete(id)
      if (reason) this.tracks.set(id, { id, state: 'unavailable', reason })
      else this.tracks.delete(id)
    }
  }

  private load(ids: string[], lookup: ResolvePlaybackTracks): Promise<void> {
    const pending = this.read(ids, lookup).then((result) => {
      for (const id of ids) {
        if (this.inFlight.get(id) !== pending) continue
        this.inFlight.delete(id)
        const song = result.state === 'ready' ? result.tracks.get(id) : undefined
        this.tracks.set(
          id,
          song
            ? readyPlaybackTrack(song)
            : { id, state: 'unavailable', reason: result.state === 'failed' ? result.reason : 'missing' }
        )
      }
    })
    for (const id of ids) this.inFlight.set(id, pending)
    return pending
  }

  private async read(ids: string[], lookup: ResolvePlaybackTracks): Promise<LookupResult> {
    try {
      const songs = await lookup(ids)
      return { state: 'ready', tracks: new Map(songs.map((song) => [song.id, song])) }
    } catch (error) {
      return { state: 'failed', reason: unavailableReason(error) }
    }
  }
}
