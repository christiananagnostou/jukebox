import { $, component$, useContext, useSignal, type QRL } from '@builder.io/qwik'
import { Link, useNavigate } from '@builder.io/qwik-city'

import { PageToolbar } from '~/components/Shared/PageToolbar'
import { MusicNote } from '~/components/svg/MusicNote'
import { StoreActionsContext } from '~/routes/layout'
import type { GroupCollection, GroupHeading, GroupQuery } from '~/services/catalog-groups'
import { prepareGroupedPlayback } from '~/services/grouped-playback'
import { libraryDestinationHref } from '~/services/library-destination'
import type { MusicSource } from '~/services/music-sources'

import { ArtistViewToggle, CollectionPlay, type ArtistView } from './CollectionControls'
import { CopyChoices } from './CopyChoices'
import { MusicSourceIcon } from './MusicSourceIcon'

export const GroupedCollectionHeader = component$<{
  collection: GroupCollection
  heading?: GroupHeading | null
  query: GroupQuery
  count: number
  sources: MusicSource[]
  artwork?: string
  loading: boolean
  onView$?: QRL<(view: ArtistView) => void>
}>((props) => {
  const actions = useContext(StoreActionsContext)
  const navigate = useNavigate()
  const playbackError = useSignal('')
  const album = props.collection.kind === 'album'
  const name = props.heading?.name || (album ? 'Album' : 'Artist')
  const artistId = props.heading?.artistId
  const artistHref = artistId ? libraryDestinationHref({ kind: 'artist', group: artistId }) : undefined
  const browseHref = album ? '/albums/' : '/artists/'
  const copyId = props.collection.kind === 'album' ? props.collection.copyId : undefined
  const exactCopy = props.heading?.copies.find((copy) => copy.id === copyId)
  const play = $(async () => {
    playbackError.value = ''
    try {
      const query = props.query
      await actions.playSelection(
        $((signal: AbortSignal) => prepareGroupedPlayback(query, { kind: props.collection.kind, label: name }, signal))
      )
    } catch {
      playbackError.value = `Jukebox could not play this ${props.collection.kind}.`
    }
  })
  return (
    <>
      <PageToolbar title={name}>
        <button type="button" onClick$={() => (window.history.length > 1 ? navigate(-1) : navigate(browseHref))}>
          Back
        </button>
      </PageToolbar>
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
            props.heading?.artist &&
            (artistHref ? (
              <Link class="focused-collection-artist" href={artistHref}>
                {props.heading.artist}
              </Link>
            ) : (
              <span class="focused-collection-artist">{props.heading.artist}</span>
            ))}
          <p class="focused-collection-count">
            {props.loading
              ? ''
              : `${props.count.toLocaleString()} ${props.query.view === 'albums' ? 'albums' : props.count === 1 ? 'track' : 'tracks'}`}
            {exactCopy && <MusicSourceIcon kind={exactCopy.sourceId === 'local' ? 'local' : 'jellyfin'} />}
          </p>
        </div>
        <div class="collection-actions">
          {!album && props.onView$ && (
            <ArtistViewToggle view={props.query.view === 'albums' ? 'albums' : 'tracks'} onView$={props.onView$} />
          )}
          {album && props.heading && props.heading.copies.length > 1 && (
            <CopyChoices
              name={name}
              copies={props.heading.copies}
              sources={props.sources}
              album={{ kind: 'album', group: props.collection.id }}
            />
          )}
          <CollectionPlay label={album ? 'Play album' : 'Play all tracks'} disabled={!props.heading} onPlay$={play} />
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
