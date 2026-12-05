import { $, component$, useComputed$, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'
import { Link, type DocumentHead } from '@builder.io/qwik-city'

import { JellyfinTrackAvailability } from '~/components/library/JellyfinTrackAvailability'
import MetadataLink from '~/components/library/MetadataLink'
import { BUILT_IN_COLLECTIONS } from '~/components/playlists/built-in-collections'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useJellyfinTrackMetadata } from '~/hooks/useJellyfinTrackMetadata'
import type { BuiltInCollectionItem, BuiltInCollectionKind } from '~/services/library-client'
import {
  collectionPlayback,
  collectionSong,
  jellyfinCollectionTrackIds,
  queryBuiltInCollection,
} from '~/services/library-client'
import { trackMetadataDestinations } from '~/services/library-destination'
import { musicScope, scopeIncludesLocal } from '~/services/music-sources'

import { StoreActionsContext, StoreContext } from './layout'

interface CollectionPreview {
  error: string
  items: BuiltInCollectionItem[]
  status: 'loading' | 'ready' | 'error'
  total: number
}

type PreviewKind = Exclude<BuiltInCollectionKind, 'favorites'>
const COLLECTIONS = BUILT_IN_COLLECTIONS.filter(
  (definition): definition is typeof definition & { kind: PreviewKind } => definition.kind !== 'favorites'
)

const emptyPreview = (): CollectionPreview => ({ error: '', items: [], status: 'loading', total: 0 })

export default component$(() => {
  const store = useContext(StoreContext)
  const storeActions = useContext(StoreActionsContext)
  const state = useStore({
    error: '',
    scope: '',
    collections: {
      recently_played: emptyPreview(),
      most_played: emptyPreview(),
      never_played: emptyPreview(),
    } satisfies Record<PreviewKind, CollectionPreview>,
  })
  const remoteIds = useComputed$(() =>
    jellyfinCollectionTrackIds(Object.values(state.collections).flatMap((preview) => preview.items))
  )
  const remote = useJellyfinTrackMetadata(remoteIds)

  useVisibleTask$(async ({ cleanup, track }) => {
    const preference = track(() => store.musicSources.preference.state)
    const scope = track(() => musicScope(store.musicSources))
    track(() => store.libraryCatalog.refreshKey)
    track(() => store.listeningHistoryRevision)
    track(() => store.musicSources.jellyfin.generation)
    if (preference !== 'ready') return
    const scopeKey = JSON.stringify(scope)
    const scopeChanged = state.scope !== scopeKey
    state.scope = scopeKey
    let active = true
    cleanup(() => {
      active = false
    })

    await Promise.all(
      COLLECTIONS.map(async ({ kind }) => {
        const preview = state.collections[kind]
        preview.error = ''
        if (scopeChanged || preview.status === 'error') Object.assign(preview, emptyPreview())
        try {
          const page = await queryBuiltInCollection({
            kind,
            limit: 5,
            offset: 0,
            sourceIds: scope.kind === 'selected' ? scope.sourceIds : undefined,
          })
          if (!active) return
          preview.items = page.items
          preview.total = page.total
          preview.status = 'ready'
        } catch {
          if (!active) return
          preview.error = 'This collection is temporarily unavailable.'
          preview.status = 'error'
        }
      })
    )
  })

  const playPreview = $(async (kind: PreviewKind, index: number) => {
    const definition = COLLECTIONS.find((collection) => collection.kind === kind)
    const playback = collectionPlayback(state.collections[kind].items, index, remote.tracks.value)
    if (!definition || !playback) return

    state.error = ''
    try {
      await storeActions.playSelection(
        $(() => ({ ...playback, source: { kind: 'collection', label: definition.label } }))
      )
    } catch {
      state.error = 'Jukebox could not play that track.'
    }
  })

  return (
    <section class="desktop-page" aria-labelledby="listen-heading">
      <PageToolbar title="Listen" id="listen-heading">
        <Link class="workspace-link" href="/songs/">
          Browse all songs
        </Link>
      </PageToolbar>
      <div class="workspace-page">
        {state.error && (
          <p class="workspace-error" role="alert">
            {state.error}
          </p>
        )}

        <div class="workspace-collection-grid">
          {COLLECTIONS.map((definition) => {
            const preview = state.collections[definition.kind]
            return (
              <section
                class="workspace-collection"
                key={definition.kind}
                aria-labelledby={`${definition.kind}-heading`}
              >
                <header>
                  <div>
                    <h2 id={`${definition.kind}-heading`}>{definition.label}</h2>
                    {preview.total > 0 && (
                      <p>
                        {preview.total.toLocaleString()} {preview.total === 1 ? 'track' : 'tracks'}
                      </p>
                    )}
                  </div>
                </header>

                {preview.status === 'loading' ? (
                  <p class="workspace-collection-empty">Loading…</p>
                ) : preview.error ? (
                  <p class="workspace-collection-empty" role="alert">
                    {preview.error}
                  </p>
                ) : preview.items.length ? (
                  <ol>
                    {preview.items.map((item, index) => {
                      const song = collectionSong(item.track, remote.tracks.value)
                      const track = remote.tracks.value[item.track.id]
                      const artistDestination = song && trackMetadataDestinations(song).artist
                      const title = song
                        ? song.title || song.file || 'Untitled track'
                        : track?.state === 'unavailable'
                          ? 'Unavailable track'
                          : 'Loading track…'
                      return (
                        <li key={`${definition.kind}:${item.track.id}`}>
                          <div class="workspace-track-row">
                            <span class="workspace-row-number">{index + 1}</span>
                            <span class="min-w-0 flex-1 text-left">
                              <button
                                type="button"
                                class="workspace-track-play block w-full truncate text-left"
                                onClick$={() => playPreview(definition.kind, index)}
                                disabled={!song}
                                title={song ? `Play ${title}` : title}
                              >
                                {title}
                              </button>
                              {artistDestination ? (
                                <MetadataLink
                                  destination={artistDestination}
                                  class="workspace-track-artist mt-1 block truncate"
                                >
                                  {song?.artist}
                                </MetadataLink>
                              ) : (
                                song && <span class="workspace-track-artist mt-1 block truncate">Unknown artist</span>
                              )}
                            </span>
                            {'sourceId' in item.track && (
                              <JellyfinTrackAvailability track={track} onRetry$={() => remote.retry(item.track.id)} />
                            )}
                            {definition.kind === 'most_played' && (
                              <span class="workspace-row-meta">{item.playCount} plays</span>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ol>
                ) : (
                  <p class="workspace-collection-empty">
                    {definition.kind === 'never_played' && !scopeIncludesLocal(store.musicSources)
                      ? 'Select On this device in Sources to see unplayed tracks.'
                      : definition.emptyMessage}
                  </p>
                )}
              </section>
            )
          })}
        </div>
      </div>
    </section>
  )
})

export const head: DocumentHead = {
  title: 'Listen · Jukebox',
  meta: [{ name: 'description', content: 'Browse your Jukebox listening history.' }],
}
