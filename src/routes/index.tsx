import { $, component$, useComputed$, useContext, useStore, useVisibleTask$ } from '@builder.io/qwik'
import { Link, type DocumentHead } from '@builder.io/qwik-city'

import { SongTable, SONG_HEADER_HEIGHT, SONG_ROW_HEIGHT } from '~/components/library/SongTable'
import { BUILT_IN_COLLECTIONS } from '~/components/playlists/built-in-collections'
import { CollectionTrackRow } from '~/components/playlists/CollectionTrackRow'
import { PageToolbar } from '~/components/Shared/PageToolbar'
import { useJellyfinTrackMetadata } from '~/hooks/useJellyfinTrackMetadata'
import type { BuiltInCollectionItem, BuiltInCollectionKind } from '~/services/library-client'
import { collectionPlayback, jellyfinCollectionTrackIds, queryBuiltInCollection } from '~/services/library-client'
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
                  <div
                    style={{
                      height: `calc(${SONG_HEADER_HEIGHT + preview.items.length * SONG_ROW_HEIGHT}px + var(--scrollbar-width))`,
                    }}
                  >
                    <SongTable
                      label={definition.label}
                      count={preview.items.length}
                      collectionColumn={definition.kind === 'most_played' ? 'history' : undefined}
                      renderItem={component$(({ index, style }) => {
                        const item = preview.items[index]
                        if (!item) return null
                        return (
                          <CollectionTrackRow
                            item={item}
                            remote={remote.tracks.value}
                            index={index}
                            style={style}
                            onRetry$={remote.retry}
                            onPlay$={$(() => playPreview(definition.kind, index))}
                            onError$={$((message) => {
                              state.error = message
                            })}
                          />
                        )
                      })}
                    />
                  </div>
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
