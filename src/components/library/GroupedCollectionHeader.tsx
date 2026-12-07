import { $, component$, noSerialize, useContext, useSignal, type NoSerialize, type QRL } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { PageToolbar } from '~/components/Shared/PageToolbar'
import { MusicNote } from '~/components/svg/MusicNote'
import type { GroupedCatalogState } from '~/hooks/useGroupedCatalog'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import type { GroupCollection, GroupQuery } from '~/services/catalog-groups'
import { firstGroupedPlaybackWindow, prepareGroupedPlayback } from '~/services/grouped-playback'
import { libraryDestinationHref } from '~/services/library-destination'
import type { MusicSource } from '~/services/music-sources'

import { ArtistViewToggle, CollectionPlay, type ArtistView } from './CollectionControls'
import { CopyChoices } from './CopyChoices'
import { MusicSourceIcon } from './MusicSourceIcon'

export const GroupedCollectionHeader = component$<{
  collection: GroupCollection
  state: Pick<GroupedCatalogState, 'revision' | 'status' | 'total' | 'metadata'>
  query: GroupQuery
  sources: MusicSource[]
  artwork?: string
  onPlayFromStart$?: QRL<() => void>
  onView$?: QRL<(view: ArtistView) => void>
}>((props) => {
  const actions = useContext(StoreActionsContext)
  const store = useContext(StoreContext)
  const firstPage = useSignal<NoSerialize<{ key: string; page: ReturnType<typeof firstGroupedPlaybackWindow> }>>()
  const prepareFirst = $(() => {
    const key = JSON.stringify([
      props.query,
      props.state.revision,
      store.musicSources.jellyfin.generation,
      store.libraryCatalog.refreshKey,
    ])
    const cached = firstPage.value
    if (cached?.key === key) return cached.page
    const page = firstGroupedPlaybackWindow(props.query)
    firstPage.value = noSerialize({ key, page })
    void page.catch(() => {
      if (firstPage.value?.page === page) firstPage.value = undefined
    })
    return page
  })
  const playbackError = useSignal('')
  const heading = props.state.metadata?.collection
  const album = props.collection.kind === 'album'
  const name = heading?.name || (album ? 'Album' : 'Artist')
  const artistId = heading?.artistId
  const artistHref = artistId ? libraryDestinationHref({ kind: 'artist', group: artistId }) : undefined
  const browseHref = album ? '/albums/' : '/artists/'
  const copyId = props.collection.kind === 'album' ? props.collection.copyId : undefined
  const exactCopy = heading?.copies.find((copy) => copy.id === copyId)
  const play = $(async () => {
    playbackError.value = ''
    try {
      if (props.onPlayFromStart$) return await props.onPlayFromStart$()
      const query = { ...props.query, view: 'tracks' as const, q: '' }
      await actions.playSelection(
        $(async (signal: AbortSignal) =>
          prepareGroupedPlayback(query, { kind: props.collection.kind, label: name }, signal, await prepareFirst())
        )
      )
    } catch {
      playbackError.value = `Jukebox could not play this ${props.collection.kind}.`
    }
  })
  return (
    <>
      <PageToolbar title={name} />
      <header class="focused-collection-header" aria-label={album ? 'Album details' : 'Artist details'}>
        {album && (
          <div class="focused-collection-art" aria-hidden="true">
            {props.artwork ? (
              <img src={props.artwork} alt="" width={112} height={112} decoding="async" />
            ) : (
              <MusicNote width="34%" height="34%" />
            )}
          </div>
        )}
        <div class="focused-collection-heading">
          <nav class="focused-collection-trail" aria-label="Library location">
            <Link href={browseHref}>{album ? 'Albums' : 'Artists'}</Link>
            <span aria-hidden="true">/</span>
            <span aria-current="page">{name}</span>
          </nav>
          {album &&
            heading?.artist &&
            (artistHref ? (
              <Link class="focused-collection-artist" href={artistHref}>
                {heading.artist}
              </Link>
            ) : (
              <span class="focused-collection-artist">{heading.artist}</span>
            ))}
          <p class="focused-collection-count">
            {props.state.status === 'loading'
              ? ''
              : `${props.state.total.toLocaleString()} ${props.query.view === 'albums' ? 'albums' : props.state.total === 1 ? 'track' : 'tracks'}`}
            {exactCopy && <MusicSourceIcon kind={exactCopy.sourceId === 'local' ? 'local' : 'jellyfin'} />}
          </p>
        </div>
        <div class="collection-actions">
          {!album && props.onView$ && (
            <ArtistViewToggle view={props.query.view === 'albums' ? 'albums' : 'tracks'} onView$={props.onView$} />
          )}
          {album && heading && heading.copies.length > 1 && (
            <CopyChoices
              name={name}
              copies={heading.copies}
              sources={props.sources}
              album={{ kind: 'album', group: props.collection.id }}
            />
          )}
          <CollectionPlay
            label={album ? 'Play album' : 'Play all tracks'}
            disabled={!heading}
            onPlay$={play}
            onPrepare$={
              props.onPlayFromStart$
                ? undefined
                : $(async () => {
                    try {
                      await prepareFirst()
                    } catch {
                      /* Retry on activation. */
                    }
                  })
            }
          />
        </div>
      </header>
      {playbackError.value && (
        <p role="alert" class="source-browse-message">
          {playbackError.value}
        </p>
      )}
    </>
  )
})
