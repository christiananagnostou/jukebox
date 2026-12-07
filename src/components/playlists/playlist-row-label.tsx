import { MusicSourceIcon } from '~/components/library/MusicSourceIcon'
import { SearchGlyph } from '~/components/svg/SearchGlyph'
import type { MusicSource } from '~/services/music-sources'

export function playlistRowLabel({
  name,
  matches: matchingTracks,
  total,
  source,
}: {
  name: string
  matches?: number
  total?: number
  source?: MusicSource['kind']
}) {
  const matches = matchingTracks || undefined
  const count = matches ?? total
  const description =
    count === undefined ? '' : `${count} ${matches ? 'matching ' : ''}${count === 1 ? 'track' : 'tracks'}`
  return (
    <>
      <span class="playlist-row-name" title={name}>
        {name}
      </span>
      {count !== undefined && (
        <span class="playlist-row-count" title={description}>
          {matches && (
            <svg
              viewBox="0 0 24 24"
              width="13"
              height="13"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              aria-hidden="true"
            >
              <SearchGlyph />
            </svg>
          )}
          <span aria-hidden="true">{count}</span>
          <span class="sr-only">{matches ? description : count}</span>
        </span>
      )}
      {source && (
        <span aria-hidden="true" class="playlist-row-source">
          <MusicSourceIcon kind={source} />
        </span>
      )}
    </>
  )
}
