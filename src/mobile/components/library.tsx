import { component$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'

import { MusicSourceIcon } from '~/components/library/MusicSourceIcon'

import { albumSummaryDestination, artistDestination, jellyfinDestination } from '../../services/library-destination'
import { resolveMusicScope } from '../../services/music-sources'
import { MobileContext } from '../context'
import { albumArtwork, destinationSourceId, detail, libraryTitle } from '../model'
import type { SourceSection, View } from '../model'
import { MobileCopyChoices } from './copies'
import { Artwork, Icon } from './primitives'
import { SongList } from './song-list'
import { SourcesPicker } from './source-picker'

const PREVIEW_ROWS = 6

const MoreResults = component$<{ id: string; automatic: boolean; busy: boolean }>((props) => {
  const { runtime } = useContext(MobileContext)
  const sentinel = useSignal<HTMLDivElement>()
  useVisibleTask$(({ cleanup, track }) => {
    if (
      !track(() => props.automatic) ||
      track(() => props.busy) ||
      !sentinel.value ||
      typeof IntersectionObserver === 'undefined'
    )
      return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void runtime.value?.library.nextPage(props.id)
      },
      { rootMargin: '320px 0px' }
    )
    observer.observe(sentinel.value)
    cleanup(() => observer.disconnect())
  })
  return (
    <div ref={sentinel}>
      <button
        class="load-more"
        type="button"
        disabled={props.busy}
        onClick$={() => runtime.value?.library.nextPage(props.id)}
      >
        {props.busy ? 'Loading…' : 'Load more'}
      </button>
    </div>
  )
})

const LibrarySection = component$<{ section: SourceSection; view: View; preview: boolean }>(
  ({ section, view, preview }) => {
    const { library, runtime } = useContext(MobileContext)
    const { source, read } = section
    const page = 'page' in read ? read.page : undefined
    const rows = preview ? (page?.rows.slice(0, PREVIEW_ROWS) ?? []) : (page?.rows ?? [])
    const single = source.kind === 'grouped' && source.sources.length === 1 ? source.sources[0] : source
    const label = single.kind === 'local' ? 'On your computer' : single.label
    const busy = read.state === 'loading' || read.state === 'refreshing' || read.state === 'paging'
    const canShowAll = preview && page && (page.rows.length > PREVIEW_ROWS || page.next)

    return (
      <section class="catalog-section" aria-label={label} aria-busy={busy}>
        {preview && (
          <div class="source-heading">
            <h3>{label}</h3>
            {canShowAll && (
              <button class="quiet-action" type="button" onClick$={() => runtime.value?.openSource(source.id)}>
                View all
              </button>
            )}
          </div>
        )}
        {rows.length > 0 && (
          <div class="catalog-items" data-layout={view}>
            {view === 'tracks' ? (
              <SongList rows={rows} sourceId={source.id} generation={library.generation} preview={preview} />
            ) : (
              rows.map((row) => {
                if (row.kind === 'albums') {
                  const { album } = row
                  const destination =
                    row.group ??
                    (source.kind === 'jellyfin'
                      ? jellyfinDestination('album', album.value)
                      : albumSummaryDestination({ ...album, isCompilation: album.isCompilation ?? !album.artistValue }))
                  return (
                    <div class="catalog-album" key={`${row.key}:${row.copies?.length ?? 0}`}>
                      <button
                        class="item album-item"
                        type="button"
                        disabled={!destination}
                        onClick$={() => destination && runtime.value?.openCollection(destination, album.name)}
                      >
                        <Artwork
                          url={
                            row.group
                              ? row.cover
                              : source.kind !== 'grouped'
                                ? albumArtwork(album, source)
                                : albumArtwork(album, source.sources[0])
                          }
                        />
                        <span class="item-copy">
                          <strong>{album.name}</strong>
                          <span class="album-copy-meta">
                            <span>{detail([album.artist, album.date], 'Unknown artist')}</span>
                            {row.showSource && (
                              <MusicSourceIcon kind={row.copies?.[0]?.sourceId === 'local' ? 'local' : 'jellyfin'} />
                            )}
                          </span>
                        </span>
                      </button>
                      {row.group && row.copies && row.copies.length > 1 && (
                        <MobileCopyChoices title={album.name} album={row.group} copies={row.copies} />
                      )}
                    </div>
                  )
                }
                if (row.kind !== 'artists') return null
                const { artist } = row
                const destination =
                  row.group ??
                  (source.kind === 'jellyfin'
                    ? jellyfinDestination('artist', artist.value)
                    : artistDestination(artist.value))
                return (
                  <button
                    key={row.key}
                    class="item artist-item"
                    type="button"
                    disabled={!destination}
                    onClick$={() => destination && runtime.value?.openCollection(destination, artist.name)}
                  >
                    <Artwork class="artist-art" />
                    <span class="item-copy">
                      <strong>{artist.name}</strong>
                      {(row.group || source.kind === 'local') && (
                        <span>
                          {artist.albumCount} album{artist.albumCount === 1 ? '' : 's'} · {artist.trackCount} track
                          {artist.trackCount === 1 ? '' : 's'}
                        </span>
                      )}
                    </span>
                  </button>
                )
              })
            )}
          </div>
        )}
        {read.state === 'loading' && (
          <p class="library-message" role="status">
            Loading…
          </p>
        )}
        {read.state === 'ready' && page?.indexing && (
          <div class="library-message">
            <span role="status">Jellyfin is building its search index.</span>
            <button class="quiet-action" type="button" onClick$={() => runtime.value?.library.retry(source.id)}>
              Check results
            </button>
          </div>
        )}
        {read.state === 'ready' && page?.sourceUnavailable && (
          <div class="library-message">
            <span role="status">Some Jellyfin libraries are unavailable.</span>
            <button class="quiet-action" type="button" onClick$={() => runtime.value?.library.refresh()}>
              Retry
            </button>
          </div>
        )}
        {read.state === 'ready' && !page?.indexing && !page?.rows.length && (
          <p class="library-message">No matching {view === 'tracks' ? 'songs' : view}.</p>
        )}
        {read.state === 'error' && (
          <div class="library-message">
            <span role="status">{read.message}</span>
            <button class="quiet-action" type="button" onClick$={() => runtime.value?.library.retry(source.id)}>
              Retry
            </button>
          </div>
        )}
        {!preview && page?.next && read.state !== 'error' && <MoreResults id={source.id} automatic busy={busy} />}
      </section>
    )
  }
)

export const Library = component$(() => {
  const { library: state, runtime } = useContext(MobileContext)
  const { sources, location, sections } = state
  const collectionSource = location.kind === 'collection' ? destinationSourceId(location.destination) : undefined
  const activeSource = location.kind === 'source' ? location.sourceId : collectionSource
  const activeSection = sections.find(({ source }) => source.id === activeSource)
  const activePage = activeSection && 'page' in activeSection.read ? activeSection.read.page : undefined
  const firstTrack = activePage?.rows[0]?.kind === 'tracks' ? activePage.rows[0] : undefined
  const catalogMissing = location.kind === 'catalog' && resolveMusicScope(sources).unavailableIds.length > 0
  const missing = catalogMissing || (activeSource && !activeSection)
  const remote = sources.jellyfin
  const preview = sections.length > 1
  const contextTitle =
    location.kind === 'collection'
      ? activeSection && !(activeSection.read.state === 'error' && !activeSection.read.page)
        ? location.label
        : location.destination.kind === 'album'
          ? 'Album'
          : 'Artist'
      : location.kind === 'source' && location.sourceId !== 'local'
        ? activeSection?.source.label || 'Jellyfin library'
        : 'On your computer'

  return (
    <main id="library">
      <header class="library-header">
        <div class="heading-row">
          <h1>Jukebox</h1>
          <SourcesPicker />
        </div>
        <form
          id="search-form"
          role="search"
          preventdefault:submit
          onSubmit$={(_, form) => runtime.value?.search(String(new FormData(form).get('search') ?? ''))}
        >
          <Icon name="search" />
          <input
            id="search"
            name="search"
            type="search"
            placeholder={`Search ${libraryTitle(state).toLowerCase()}`}
            aria-label="Search library"
            value={state.search}
            onInput$={(_, input) => {
              state.search = input.value
              if (!input.value && state.query) return runtime.value?.search('')
            }}
          />
          <button class="icon-button" type="submit" aria-label="Search">
            <Icon name="arrow" />
          </button>
        </form>
        {location.kind !== 'catalog' && (
          <div id="context">
            <button
              id="back"
              class="icon-button"
              type="button"
              aria-label="Back"
              onClick$={() => runtime.value?.back()}
            >
              <Icon name="back" />
            </button>
            <strong id="context-label">{contextTitle}</strong>
            {location.kind === 'collection' && firstTrack && (
              <button
                class="quiet-action"
                type="button"
                data-player-action="track"
                data-first-track-id={firstTrack.track.id}
                data-source-id={activeSource}
                data-browse-generation={state.generation}
              >
                {state.query
                  ? 'Play results'
                  : location.destination.kind === 'album'
                    ? 'Play album'
                    : 'Play all tracks'}
              </button>
            )}
            {location.kind === 'collection' &&
              'group' in location.destination &&
              location.destination.kind === 'album' &&
              activePage?.copies && (
                <MobileCopyChoices album={location.destination} copies={activePage.copies} title={location.label} />
              )}
          </div>
        )}
        {location.kind === 'collection' && location.destination.kind === 'artist' && (
          <div class="catalog-view-toggle" role="group" aria-label="Artist view">
            <button
              class="quiet-action"
              type="button"
              aria-pressed={state.view === 'albums'}
              onClick$={() => runtime.value?.library.switchArtistView('albums')}
            >
              Albums
            </button>
            <button
              class="quiet-action"
              type="button"
              aria-pressed={state.view === 'tracks'}
              onClick$={() => runtime.value?.library.switchArtistView('tracks')}
            >
              Tracks
            </button>
          </div>
        )}
        <div class="section-heading">
          <h2 id="view-title">{libraryTitle(state)}</h2>
          <div class="status-row">
            <p id="status" role="status">
              {sections.some(({ read }) => 'page' in read && read.page?.offline) ? 'Offline' : ''}
            </p>
            <button
              id="refresh-library"
              class="icon-button"
              type="button"
              aria-label="Refresh library"
              onClick$={() => runtime.value?.library.refresh()}
            >
              <Icon name="refresh" />
            </button>
          </div>
        </div>
      </header>
      <div id="items">
        {sections.map((section) => (
          <LibrarySection key={section.source.id} section={section} view={state.view} preview={preview} />
        ))}
        {missing && (
          <div class="library-message">
            <span role="status">
              {remote.state === 'checking'
                ? 'Checking Jellyfin…'
                : remote.state === 'unavailable'
                  ? remote.message
                  : 'Enable the library for mobile sharing in desktop Library settings.'}
            </span>
            {remote.state !== 'checking' && (
              <button class="quiet-action" type="button" onClick$={() => runtime.value?.library.discover()}>
                Retry
              </button>
            )}
          </div>
        )}
      </div>
    </main>
  )
})
