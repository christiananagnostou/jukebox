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
  const before = useSignal<HTMLDivElement>()
  const after = useSignal<HTMLDivElement>()
  const range = useSignal({ startIndex: 0, endIndex: 12 })

  useVisibleTask$(
    ({ track, cleanup }) => {
      if (typeof window === 'undefined') return
      const count = track(() => props.rows.length)
      if (track(() => props.preview)) {
        if (before.value) before.value.style.height = '0px'
        if (after.value) after.value.style.height = '0px'
        return
      }
      const element = group.value
      if (!element || !before.value || !after.value) return
      const prefix = before.value
      const suffix = after.value
      const rowHeight = parseFloat(getComputedStyle(element).getPropertyValue('--song-row-height'))
      if (!(rowHeight > 0)) return
      let frame = 0
      function update() {
        frame = 0
        const top = element!.getBoundingClientRect().top
        const viewport = Math.max(0, window.innerHeight - Math.max(0, top))
        const offset = Math.min(count * rowHeight, Math.max(0, -top))
        const next = computeVirtualRange(offset, viewport, rowHeight, count, OVERSCAN)
        prefix.style.height = `${next.startIndex * rowHeight}px`
        suffix.style.height = `${Math.max(0, count - next.endIndex - 1) * rowHeight}px`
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

  return (
    <div class="song-rows" ref={group}>
      <div ref={before} aria-hidden="true" />
      {(props.preview ? props.rows : props.rows.slice(range.value.startIndex, range.value.endIndex + 1)).map((row) => {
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
      <div ref={after} aria-hidden="true" />
    </div>
  )
})
