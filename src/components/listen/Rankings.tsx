import { $, component$, useContext, useSignal } from '@builder.io/qwik'
import { convertFileSrc } from '@tauri-apps/api/core'

import MetadataLink from '~/components/library/MetadataLink'
import { MusicNote } from '~/components/svg/MusicNote'
import type { GroupedCatalogState } from '~/hooks/useGroupedCatalog'
import { StoreActionsContext } from '~/routes/layout'
import { groupSong, type ListeningLeader } from '~/services/catalog-groups'
import { parseJellyfinId } from '~/services/jellyfin'
import {
  listeningTime,
  timeChange,
  type ListeningStats,
  type ListeningRange,
  formatDay,
  shortTime,
} from '~/services/listening'

const charts = [
  ['artist', 'Top artists'],
  ['album', 'Top albums'],
  ['track', 'Top songs'],
] as const

const discoveries = [
  ['discovery', 'New artists'],
  ['rediscovery', 'Rediscovered albums'],
] as const
export const Rankings = component$<{ state: GroupedCatalogState; stats: ListeningStats; range: ListeningRange }>(
  ({ state, stats, range }) => {
    const actions = useContext(StoreActionsContext)
    const error = useSignal('')
    const scope = stats.scope
    const start = scope?.start ?? 0
    const leaders = scope ? (state.metadata?.overview?.leaders ?? []).slice(start, scope.end) : []
    const list = (kind: ListeningLeader['kind']) =>
      leaders.flatMap((entry, index) => {
        const row = state.pages['0']?.[index + start]
        return entry.kind === kind && row?.kind === 'tracks' ? [{ entry, row, song: groupSong(row) }] : []
      })
    const play = $(async (id: string) => {
      const songs = leaders.flatMap((entry, i) => {
        const row = state.pages['0']?.[i + start]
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
    const renderList = ([kind, label]: readonly [ListeningLeader['kind'], string]) => {
      const items = list(kind)
      if (!items.length) return null
      return (
        <section key={kind} aria-label={label}>
          <h2>{label}</h2>
          <ol>
            {items.map(({ entry, song, row }) => {
              const artist = kind === 'artist' || kind === 'discovery'
              const album = kind === 'album' || kind === 'rediscovery'
              const name = artist ? song.artist : album ? song.album : song.title
              const destination =
                artist && row.artistId
                  ? { kind: 'artist' as const, group: row.artistId }
                  : album && row.albumId
                    ? { kind: 'album' as const, group: row.albumId, copyId: row.albumCopyId ?? undefined }
                    : null
              const art =
                song.visualsPath && (parseJellyfinId(song.id) ? song.visualsPath : convertFileSrc(song.visualsPath))
              const duration = entry.listenedMs ? listeningTime(entry.listenedMs) : ''
              const trend = duration && timeChange(entry.listenedMs, entry.previousMs)
              const detail = entry.plays === 1 ? '1 play' : entry.plays + ' plays'
              const title = [
                name,
                artist ? '' : song.artist,
                detail,
                duration,
                trend ? trend + ' vs previous period' : '',
              ]
                .filter(Boolean)
                .join(' · ')
              return (
                <li key={kind + row.id + song.id}>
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
                    <small>{artist ? duration || song.album : song.artist}</small>
                  </div>
                  <span class="listening-rank-time" title={title}>
                    {kind === 'rediscovery' ? entry.gapDays + ' days away' : detail}
                  </span>
                </li>
              )
            })}
          </ol>
        </section>
      )
    }
    const favorite = list('artist')[0]
    const monthly = range.period === 'Month' && !!scope?.plays
    const recap = monthly
      ? [
          scope?.discoveries ? scope.discoveries + (scope.discoveries === 1 ? ' new artist' : ' new artists') : '',
          scope?.rediscoveries
            ? scope.rediscoveries + (scope.rediscoveries === 1 ? ' album revisited' : ' albums revisited')
            : '',
        ].filter(Boolean)
      : []
    return (
      <>
        {error.value && (
          <p role="alert" class="songs-preference-error">
            {error.value}
          </p>
        )}
        {leaders.length > 0 && <div class="listening-ranks">{charts.map(renderList)}</div>}
        {stats.total > 0 && (
          <dl class="listening-insights">
            <div>
              <dt>Days listened</dt>
              <dd>{stats.count}</dd>
            </div>
            <div>
              <dt>Longest streak</dt>
              <dd>
                {stats.streak} {stats.streak === 1 ? 'day' : 'days'}
              </dd>
            </div>
            {stats.comparison && (
              <div>
                <dt>
                  vs. last {range.period.toLowerCase()}
                  {range.end < range.last ? ' to date' : ''}
                </dt>
                <dd>{stats.comparison}</dd>
              </div>
            )}
            {range.period === 'Year' && stats.peakDay && stats.peakDay.date !== stats.record?.date && (
              <div>
                <dt>Peak day in {range.label}</dt>
                <dd>
                  {formatDay(stats.peakDay.date, { month: 'short', day: 'numeric' })} · {shortTime(stats.peakDay.ms)}
                </dd>
              </div>
            )}
            {stats.record && (
              <div>
                <dt>Best day · past year</dt>
                <dd>
                  {formatDay(stats.record.date, { month: 'short', day: 'numeric' })} · {shortTime(stats.record.ms)}
                </dd>
              </div>
            )}
          </dl>
        )}
        {monthly && (
          <section class="listening-recap" aria-label="Monthly recap">
            <h2>{formatDay(range.start, { month: 'long' })} on repeat</h2>
            <p>
              {scope.plays} {scope.plays === 1 ? 'play' : 'plays'} across {scope.tracks}{' '}
              {scope.tracks === 1 ? 'song' : 'songs'}
              {scope.albums ? ' and ' + scope.albums + (scope.albums === 1 ? ' album' : ' albums') : ''}.{' '}
              {favorite
                ? favorite.song.artist +
                  ' led with ' +
                  favorite.entry.plays +
                  (favorite.entry.plays === 1 ? ' play.' : ' plays.')
                : ''}
            </p>
            {recap.length > 0 && <small>{recap.join(' · ')}</small>}
          </section>
        )}
        {!!(scope?.discoveries || scope?.rediscoveries) && (
          <div class="listening-ranks listening-finds">{discoveries.map(renderList)}</div>
        )}
      </>
    )
  }
)
