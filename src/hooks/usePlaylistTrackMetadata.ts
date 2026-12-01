import { $, noSerialize, useContext, useSignal, useVisibleTask$, type NoSerialize, type Signal } from '@builder.io/qwik'

import type { PlaybackTrackView } from '~/App'
import { StoreContext } from '~/routes/layout'
import { jellyfinResolveTracks, jellyfinSong, subscribeJellyfinSession } from '~/services/jellyfin'
import { LOCAL_SOURCE } from '~/services/music-sources'
import { PlaybackMetadata } from '~/services/playback-metadata'
import { playlistEntryAt, type PlaylistCatalogState, type PlaylistEntry } from '~/services/playlist-client'

export function usePlaylistTrackMetadata(
  entries: PlaylistCatalogState<PlaylistEntry>,
  range: Signal<{ start: number; end: number }>
) {
  const store = useContext(StoreContext)
  const cache = useSignal<NoSerialize<PlaybackMetadata>>()
  const tracks = useSignal<Record<string, PlaybackTrackView>>({})
  const revision = useSignal(0)
  const knownGeneration = useSignal<number>()

  useVisibleTask$(({ cleanup }) => {
    const metadata = new PlaybackMetadata(
      async () => [],
      async (ids) => (await jellyfinResolveTracks(ids)).map((item) => jellyfinSong(item))
    )
    cache.value = noSerialize(metadata)
    const unsubscribe = subscribeJellyfinSession((event) => {
      metadata.clearRemote(event === 'expired' ? 'signIn' : undefined)
      tracks.value = {}
      revision.value += 1
    })
    cleanup(() => {
      unsubscribe()
      metadata.clearRemote()
    })
  })

  useVisibleTask$(({ track, cleanup }) => {
    const metadata = track(() => cache.value)
    const connection = track(() => store.musicSources.jellyfin)
    track(() => revision.value)
    const ids = track(
      () =>
        new Set(
          Object.values(entries.pages).flatMap((page) =>
            page.filter((entry) => entry.sourceId !== LOCAL_SOURCE.id).map((entry) => entry.songId)
          )
        )
    )
    const visible = track(() => {
      const { start, end } = range.value
      const result: string[] = []
      for (let index = start; index <= Math.min(end, entries.total - 1); index += 1) {
        const entry = playlistEntryAt(entries, index)
        if (entry && entry.sourceId !== LOCAL_SOURCE.id) result.push(entry.songId)
      }
      return result
    })
    if (!metadata) return
    if (knownGeneration.value !== connection.generation) {
      knownGeneration.value = connection.generation
      metadata.clearRemote()
    }
    metadata.retain(ids)
    let current = true
    cleanup(() => {
      current = false
    })
    const publish = () => {
      if (
        !current ||
        revision.value !== authorization ||
        store.musicSources.jellyfin.generation !== connection.generation
      )
        return
      tracks.value = Object.fromEntries([...ids].map((id) => [id, metadata.get(id)]))
    }
    const authorization = revision.value
    if (connection.state !== 'ready') {
      tracks.value =
        connection.state === 'checking'
          ? {}
          : Object.fromEntries(
              [...ids].map((id) => [
                id,
                { id, state: 'unavailable', reason: connection.state === 'disconnected' ? 'signIn' : 'unreachable' },
              ])
            )
      return
    }
    publish()
    void metadata.resolve(visible).then(publish)
  })

  const retry = $(async (id: string) => {
    const metadata = cache.value
    if (!metadata || store.musicSources.jellyfin.state !== 'ready') return
    const authorization = revision.value
    await metadata.resolve([id], true)
    if (authorization === revision.value && id in tracks.value)
      tracks.value = { ...tracks.value, [id]: metadata.get(id) }
  })
  return { tracks, retry }
}
