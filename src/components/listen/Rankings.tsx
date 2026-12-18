import { $, component$, useContext, useSignal } from '@builder.io/qwik'
import { convertFileSrc } from '@tauri-apps/api/core'

import MetadataLink from '~/components/library/MetadataLink'
import { MusicNote } from '~/components/svg/MusicNote'
import type { GroupedCatalogState } from '~/hooks/useGroupedCatalog'
import { StoreActionsContext } from '~/routes/layout'
import { groupSong, type ListeningLeader } from '~/services/catalog-groups'
import { parseJellyfinId } from '~/services/jellyfin'
import { listeningTime, timeChange } from '~/services/listening'

const charts = [
  ['artist', 'Top artists'],
  ['album', 'Top albums'],
  ['track', 'Top songs'],
] as const

export const Rankings = component$<{ state: GroupedCatalogState }>(({ state }) => {
  const actions = useContext(StoreActionsContext)
  const error = useSignal('')
  const leaders = state.metadata?.overview?.leaders ?? []
  const list = (kind: ListeningLeader['kind']) =>
    leaders.flatMap((entry, index) => {
      const row = state.pages['0']?.[index]
      return entry.kind === kind && row?.kind === 'tracks' ? [{ entry, row, song: groupSong(row) }] : []
    })
  const play = $(async (id: string) => {
    const songs = (state.metadata?.overview?.leaders ?? []).flatMap((entry, i) => {
      const row = state.pages['0']?.[i]
      return entry.kind === 'track' && row?.kind === 'tracks' ? [groupSong(row)] : []
    })
    const index = songs.findIndex((song) => song.id === id)
    if (index < 0) return
    error.value = ''
    try {
      await actions.playTracks(songs, index, { kind: 'collection', label: 'Top songs' })
    } catch {
      error.value = 'Could not play this track. Try again.'
    }
  })
  return (
    <>
      {error.value && (
        <p role="alert" class="songs-preference-error">
          {error.value}
        </p>
      )}
      <div class="listening-ranks">
        {charts.map(([kind, label]) => {
          const items = list(kind)
          if (!items.length) return null
          return (
            <section key={kind} aria-label={label}>
              <h2>{label}</h2>
              <ol>
                {items.map(({ entry, song, row }, i) => {
                  const name = kind === 'artist' ? song.artist : kind === 'album' ? song.album : song.title
                  const destination =
                    kind === 'artist' && row.artistId
                      ? { kind: 'artist' as const, group: row.artistId }
                      : kind === 'album' && row.albumId
                        ? { kind: 'album' as const, group: row.albumId, copyId: row.albumCopyId ?? undefined }
                        : null
                  const art =
                    song.visualsPath && (parseJellyfinId(song.id) ? song.visualsPath : convertFileSrc(song.visualsPath))
                  const trend = timeChange(entry.listenedMs, entry.previousMs)
                  const detail = entry.plays === 1 ? '1 listen' : entry.plays + ' listens'
                  const title = [
                    name,
                    kind === 'artist' ? '' : song.artist,
                    detail,
                    listeningTime(entry.listenedMs),
                    trend ? trend + ' vs previous period' : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                  return (
                    <li key={kind + row.id + song.id}>
                      <span class="listening-order">{i + 1}</span>
                      <span class="listening-art" aria-hidden="true">
                        <MusicNote width="45%" height="45%" />
                        {art && (
                          <img
                            key={art}
                            src={art}
                            loading="lazy"
                            decoding="async"
                            alt=""
                            onError$={(_, img) => (img.hidden = true)}
                          />
                        )}
                      </span>
                      <div class="listening-rank-label">
                        {destination ? (
                          <MetadataLink destination={destination} title={title}>
                            {name}
                          </MetadataLink>
                        ) : kind === 'track' ? (
                          <button
                            type="button"
                            aria-label={`Play ${name} by ${song.artist}`}
                            title={title}
                            onClick$={() => play(song.id)}
                          >
                            {name}
                          </button>
                        ) : (
                          <span title={title}>{name}</span>
                        )}
                        <small>{kind === 'artist' ? detail : song.artist}</small>
                      </div>
                      <span class="listening-rank-time" title={title}>
                        {listeningTime(entry.listenedMs)}
                        <span aria-hidden="true">
                          <i style={{ width: (100 * entry.listenedMs) / items[0].entry.listenedMs + '%' }} />
                        </span>
                      </span>
                    </li>
                  )
                })}
              </ol>
            </section>
          )
        })}
      </div>
    </>
  )
})
