import { $, component$, useComputed$, useSignal } from '@builder.io/qwik'
import { Link } from '@builder.io/qwik-city'

import { CatalogTrackTable, useCatalogTracks } from '~/components/library'
import { CopyChoices } from '~/components/library/CopyChoices'
import { GroupedCatalogFeedback } from '~/components/library/GroupedCatalogFeedback'
import MetadataLink from '~/components/library/MetadataLink'
import { MusicSourceIcon } from '~/components/library/MusicSourceIcon'
import { EmptyState } from '~/components/Shared/EmptyState'
import { MusicNote } from '~/components/svg/MusicNote'
import { NavigationIcon } from '~/components/svg/NavigationIcon'
import { useGroupedCatalog } from '~/hooks/useGroupedCatalog'
import type { GroupAlbum, ListenShelf } from '~/services/catalog-groups'
import { albumCover } from '~/services/desktop-catalog-groups'
import { libraryDestinationHref } from '~/services/library-destination'

import { ListenActions, ShuffleButton, useListenKeys } from './shared'

const shelves = {
  shuffle: ['Record shelf', 'No albums in these sources yet.'],
  rediscover: ['Rediscover', 'Finish a track to revisit its album here.'],
  barelyPlayed: ['Barely explored', 'No albums with just one track played in Jukebox.'],
  unplayed: ['Unplayed in Jukebox', 'Every album here has a play in your Jukebox history.'],
} satisfies Record<ListenShelf, string[]>

function albumKey(album: GroupAlbum) {
  return album.id + '/' + album.copies[0].id
}

// Give a sleeve a stable color without downloading every cover from the server.
function spineColor(album: GroupAlbum) {
  let hash = 0
  for (const char of albumKey(album)) hash = (hash * 31 + char.charCodeAt(0)) | 0
  return Math.abs(hash) % 10
}

const RecordTracks = component$<{ album: GroupAlbum; copyId?: string }>(({ album, copyId }) => {
  const collection = { kind: 'album' as const, id: album.id, copyId }
  const tracks = useCatalogTracks({ collection })
  const destination = { kind: 'album' as const, group: album.id, copyId }
  return (
    <>
      <div class="listen-summary">
        <div class="listen-title" aria-live="polite" aria-atomic="true">
          <h2>
            <MetadataLink destination={destination} title={album.name}>
              {album.name}
            </MetadataLink>
          </h2>
          <p>
            {album.artistId ? (
              <MetadataLink destination={{ kind: 'artist', group: album.artistId }} title={album.artist}>
                {album.artist}
              </MetadataLink>
            ) : (
              <span>{album.artist}</span>
            )}
            {album.year && <span>{album.year}</span>}
            {album.copies.length > 1 ? (
              <CopyChoices album={destination} copies={album.copies} sources={tracks.sources.value} name={album.name} />
            ) : (
              <MusicSourceIcon kind={album.copies[0]?.sourceId === 'local' ? 'local' : 'jellyfin'} />
            )}
          </p>
        </div>
        <ListenActions tracks={tracks} label="Play album" />
      </div>
      <CatalogTrackTable tracks={tracks} />
    </>
  )
})

export const Crates = component$(() => {
  const shelf = useSignal<ListenShelf>('shuffle')
  const seed = useSignal(Math.floor(Date.now() / 86400000))
  const key = useSignal('')
  const { state, query, refresh, reportedCount } = useGroupedCatalog({
    view: 'albums',
    listen: useComputed$(() => ({ kind: 'crate' as const, shelf: shelf.value, seed: seed.value })),
  })
  const albums = useComputed$(() =>
    (state.pages['0'] ?? []).filter((item): item is GroupAlbum => item.kind === 'albums')
  )
  const position = useComputed$(() => {
    const index = albums.value.findIndex((album) => albumKey(album) === key.value)
    return index < 0 ? Math.floor(albums.value.length / 2) : index
  })
  const move = $((step: number) => {
    const count = albums.value.length
    if (count) key.value = albumKey(albums.value[(position.value + step + count) % count])
  })
  useListenKeys(move)
  const selected = albums.value[position.value]
  const count = albums.value.length
  return (
    <>
      <div class="listen-controls">
        <label class="listen-select">
          <select
            aria-label="Choose a crate"
            value={shelf.value}
            onChange$={(_, field) => {
              shelf.value = field.value as ListenShelf
              key.value = ''
            }}
          >
            {Object.entries(shelves).map(([id, [label]]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          <NavigationIcon name="chevron" />
        </label>
        <div class="listen-actions">
          {count > 1 && (
            <>
              <button
                type="button"
                class="listen-icon listen-prev"
                aria-label="Previous record"
                onClick$={() => move(-1)}
              >
                <NavigationIcon name="chevron" />
              </button>
              <span class="listen-position">
                {position.value + 1} of {count}
              </span>
              <button type="button" class="listen-icon" aria-label="Next record" onClick$={() => move(1)}>
                <NavigationIcon name="chevron" />
              </button>
            </>
          )}
          {shelf.value !== 'rediscover' && (
            <ShuffleButton
              label="Shuffle crate"
              onPick$={$(() => {
                key.value = ''
                seed.value++
              })}
            />
          )}
        </div>
      </div>
      <GroupedCatalogFeedback state={state} query={query.value} onRetry$={refresh} />
      {selected ? (
        <>
          <div class="listen-shelf" role="group" aria-label="Record shelf">
            {albums.value.map((album, i) => {
              const current = i === position.value
              if (current) {
                const cover = albumCover(album)
                return (
                  <Link
                    class="listen-cover"
                    key={albumKey(album)}
                    data-color={spineColor(album)}
                    aria-label={`${album.name} by ${album.artist}`}
                    title={`Open ${album.name}`}
                    href={libraryDestinationHref({
                      kind: 'album',
                      group: album.id,
                      copyId: query.value.collapse ? undefined : album.copies[0].id,
                    })}
                  >
                    <span class="listen-sleeve">
                      <MusicNote width="24%" height="24%" />
                      <strong>{album.name}</strong>
                    </span>
                    {cover && (
                      <img key={cover} src={cover} alt="" decoding="async" onError$={(_, img) => (img.hidden = true)} />
                    )}
                  </Link>
                )
              }
              const distance = Math.abs(i - position.value)
              return (
                <button
                  type="button"
                  key={albumKey(album)}
                  class="listen-spine"
                  data-color={spineColor(album)}
                  data-range={distance > 5 ? 'far' : distance > 2 ? 'middle' : 'near'}
                  title={`${album.name} — ${album.artist}`}
                  aria-label={`${album.name} by ${album.artist}`}
                  tabIndex={-1}
                  onClick$={(_, button) => {
                    key.value = albumKey(album)
                    button.blur()
                  }}
                >
                  <strong>{album.artist || album.name}</strong>
                  {album.year && <small>{album.year}</small>}
                </button>
              )
            })}
          </div>
          <RecordTracks
            key={albumKey(selected) + query.value.collapse}
            album={selected}
            copyId={query.value.collapse ? undefined : selected.copies[0].id}
          />
        </>
      ) : reportedCount.value === 0 ? (
        <EmptyState message={shelves[shelf.value][1]}>
          {shelf.value === 'shuffle' ? (
            <Link href="/import/" class="page-utility-button">
              Import music
            </Link>
          ) : (
            <button class="page-utility-button" type="button" onClick$={() => (shelf.value = 'shuffle')}>
              Browse record shelf
            </button>
          )}
        </EmptyState>
      ) : null}
    </>
  )
})
