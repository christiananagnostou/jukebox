import { $, useComputed$, useContext, useSignal, useStore, useVisibleTask$, type Signal } from '@builder.io/qwik'

import type { Song } from '~/App'
import { StoreContext } from '~/routes/layout'
import { jellyfinFavoriteRating, setJellyfinFavoriteRating } from '~/services/jellyfin'
import { updateFavoriteRating } from '~/services/library-db'
import { playbackTrackOccurrences } from '~/services/playback-view'
import { getErrorMessage } from '~/utils/Errors'

type Rating = Song['favorRating']
type FavoriteState =
  | { state: 'loading' }
  | { state: 'ready'; rating: Rating }
  | { state: 'retry'; message: string }
  | { state: 'blocked'; message: string }

export function usePlaybackFavorite(current: Signal<Song | undefined>) {
  const store = useContext(StoreContext)
  const remote = useSignal<{ id: string; generation: number; favorite: FavoriteState }>()
  const retry = useSignal(0)
  const pending = useStore<Record<string, true>>({})
  const failure = useSignal<{ id: string; message: string }>()

  useVisibleTask$(async ({ cleanup, track }) => {
    const id = track(() => current.value?.id)
    if (!id?.startsWith('jf_')) {
      remote.value = undefined
      return
    }
    const connection = track(() => store.musicSources.jellyfin)
    const revision = track(() => store.jellyfinRatingsRevision)
    track(() => retry.value)
    if (connection.state !== 'ready') {
      remote.value = undefined
      return
    }
    const generation = connection.generation
    let active = true
    cleanup(() => {
      active = false
    })
    const publish = (favorite: FavoriteState) => {
      if (
        active &&
        id === current.value?.id &&
        generation === store.musicSources.jellyfin.generation &&
        revision === store.jellyfinRatingsRevision
      )
        remote.value = { id, generation, favorite }
    }
    if (remote.value?.id !== id || remote.value.generation !== generation || remote.value.favorite.state !== 'ready')
      publish({ state: 'loading' })
    try {
      const rating = await jellyfinFavoriteRating(id)
      publish({ state: 'ready', rating })
    } catch (error) {
      const message = getErrorMessage(error)
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      publish({ state: code === 'unverified_account' || code === 'disconnected' ? 'blocked' : 'retry', message })
    }
  })

  const favorite = useComputed$((): FavoriteState => {
    const song = current.value
    if (!song) return { state: 'blocked', message: 'No track selected' }
    if (!song.id.startsWith('jf_')) return { state: 'ready', rating: song.favorRating }
    const connection = store.musicSources.jellyfin
    if (connection.state === 'checking') return { state: 'loading' }
    if (connection.state !== 'ready') return { state: 'blocked', message: 'Connect to Jellyfin to rate this track.' }
    const result = remote.value
    return result?.id === song.id && result.generation === connection.generation
      ? result.favorite
      : { state: 'loading' }
  })
  const error = useComputed$(() => (failure.value?.id === current.value?.id ? failure.value?.message : undefined))
  const saving = useComputed$(() => !!current.value && !!pending[current.value.id])
  const next = useComputed$(() =>
    favorite.value.state === 'ready' ? (((favorite.value.rating + 1) % 3) as Rating) : 0
  )

  const cycle = $(async () => {
    const song = current.value
    const value = favorite.value
    if (!song || pending[song.id]) return
    if (value.state === 'retry') {
      retry.value += 1
      return
    }
    if (value.state !== 'ready') return
    const rating = next.value
    const id = song.id
    const generation = store.musicSources.jellyfin.generation
    pending[id] = true
    failure.value = undefined
    try {
      if (id.startsWith('jf_')) {
        await setJellyfinFavoriteRating(id, rating)
        if (current.value?.id === id && store.musicSources.jellyfin.generation === generation)
          remote.value = { id, generation, favorite: { state: 'ready', rating } }
        store.jellyfinRatingsRevision += 1
      } else {
        await updateFavoriteRating(id, rating)
        for (const occurrence of playbackTrackOccurrences(store.playback, id)) occurrence.favorRating = rating
        store.libraryCatalog.refreshKey += 1
      }
    } catch (error) {
      if (current.value?.id === id) {
        failure.value = { id, message: getErrorMessage(error) }
      }
    } finally {
      delete pending[id]
    }
  })
  return { favorite, saving, next, cycle, error }
}
