import { component$, useContext, useSignal, useVisibleTask$ } from '@builder.io/qwik'

import { TrackSourceIcon } from '~/components/library/MusicSourceIcon'

import { computeVirtualRange } from '../../components/Shared/virtual-range'
import { MobileContext } from '../context'
import { detail, trackArtwork } from '../model'
import type { CatalogRow } from '../model'
import { MobileCopyChoices } from './copies'
import { Artwork } from './primitives'

const OVERSCAN = 6

export const SongList = component$<{
  rows: CatalogRow[]
  sourceId: string
  generation: number
  preview: boolean
}>((props) => {
  const { player } = useContext(MobileContext)
  const group = useSignal<HTMLDivElement>()
  const range = useSignal({ startIndex: 0, endIndex: 12 })

  useVisibleTask$(
    ({ track, cleanup }) => {
      if (typeof window === 'undefined') return
      const count = track(() => props.rows.length)
      if (track(() => props.preview)) return
      const element = group.value
      if (!element) return
      const rowHeight = parseFloat(getComputedStyle(element).getPropertyValue('--song-row-height'))
      if (!(rowHeight > 0)) return
      let frame = 0
      function update() {
        frame = 0
        const top = element!.getBoundingClientRect().top
        const viewport = Math.max(0, window.innerHeight - Math.max(0, top))
        const offset = Math.min(count * rowHeight, Math.max(0, -top))
        const next = computeVirtualRange(offset, viewport, rowHeight, count, OVERSCAN)
        if (next.startIndex !== range.value.startIndex || next.endIndex !== range.value.endIndex) range.value = next
      }
      function schedule() {
        if (!frame) frame = requestAnimationFrame(update)
      }
      update()
      window.addEventListener('scroll', schedule, { passive: true })
      window.addEventListener('resize', schedule)
      cleanup(() => {
        cancelAnimationFrame(frame)
        window.removeEventListener('scroll', schedule)
        window.removeEventListener('resize', schedule)
      })
    },
    { strategy: 'document-ready' }
  )

  const start = props.preview ? 0 : Math.min(range.value.startIndex, props.rows.length)
  const end = props.preview ? props.rows.length : Math.min(range.value.endIndex + 1, props.rows.length)
  const rows = props.preview ? props.rows : props.rows.slice(start, end)
  return (
    <div class="song-rows" ref={group}>
      <div aria-hidden="true" style={{ height: `calc(var(--song-row-height) * ${start})` }} />
      {rows.map((row) => {
        if (row.kind !== 'tracks') return null
        const { track } = row
        const playing = player.active?.id === track.id || row.copies?.some(({ id }) => id === player.active?.id)
        return (
          <div class="catalog-song-row" key={row.key}>
            <button
              class={`item song-item ${playing ? 'is-current' : ''}`}
              data-track-id={track.id}
              data-source-id={props.sourceId}
              data-browse-generation={props.generation}
              data-player-action="track"
              type="button"
              disabled={!player.ready}
            >
              <Artwork url={trackArtwork(track)} />
              <span class="item-copy">
                <strong>{track.title || track.file}</strong>
                <span>{detail([track.artist, track.album], 'Unknown artist')}</span>
              </span>
              <span class="item-duration">{track.duration}</span>
              {row.showSource && <TrackSourceIcon id={playing ? (player.active?.id ?? track.id) : track.id} />}
            </button>
            {row.copies && row.copies.length > 1 && (
              <MobileCopyChoices
                title={track.title}
                copies={row.copies}
                playback={{ id: track.id, sourceId: props.sourceId, generation: props.generation }}
              />
            )}
          </div>
        )
      })}
      <div aria-hidden="true" style={{ height: `calc(var(--song-row-height) * ${props.rows.length - end})` }} />
    </div>
  )
})
