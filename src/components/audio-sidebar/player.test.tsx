import { $, component$, useContextProvider, useStore } from '@builder.io/qwik'
import { createDOM } from '@builder.io/qwik/testing'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@builder.io/qwik-city', () => ({
  Link: (props: { children?: unknown }) => props.children ?? null,
}))

vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (path: string) => path,
  invoke: vi.fn(),
}))

import type { Song, Store, StoreActions } from '~/App'
import { StoreActionsContext, StoreContext } from '~/routes/layout'
import { createMusicSources } from '~/services/music-sources'
import { createPlaybackViewState, readyPlaybackTrack } from '~/services/playback-view'

import Player from './player'
import Queue from './queue'
import { trackFacts } from './track-facts'

function song(id: string, title: string, artist: string, album: string): Song {
  return {
    album,
    artist,
    bpm: 0,
    codec: 'flac',
    compilation: 0,
    date: '2026',
    dateAdded: '',
    duration: '0:03:00.000',
    encoder: '',
    favorRating: 0,
    file: `${id}.flac`,
    genre: '',
    id,
    path: `/music/${id}.flac`,
    sampleRate: '44100',
    side: 1,
    startTime: 0,
    title,
    trackNumber: 1,
    trackTotal: 1,
    visualsPath: '',
  }
}

const first = song('first', 'Morning At Boma Park', 'Andreas Vollenweider', 'Book Of Roses')
const firstUpcoming = song('first-upcoming', 'The Grand Ball Of The Duljas', 'Andreas Vollenweider', 'Book Of Roses')
const second = song('second', "It's In The Rain", 'Enya', 'Amarantine')
const secondUpcoming = song('second-upcoming', 'Amarantine', 'Enya', 'Amarantine')

const Harness = component$(() => {
  const store = useStore({
    pendingRatings: {},
    libraryCatalog: { folderErrors: {}, refreshKey: 0 },
    musicSources: createMusicSources(),
    compactPlayer: false,
    equalizer: { preset: 'off', message: '' },
    playback: {
      ...createPlaybackViewState(),
      context: [first, firstUpcoming].map(readyPlaybackTrack),
      current: readyPlaybackTrack(first),
      currentContextIndex: 0,
      upcomingIndices: [1],
      source: { kind: 'album', label: 'Book Of Roses' },
      volumePercent: 37,
    },
  } as Store)
  useContextProvider(StoreContext, store)
  useContextProvider(StoreActionsContext, {
    setVolumePercent: $((volumePercent: number) => {
      store.playback.volumePercent = volumePercent
    }),
  } as StoreActions)

  const swap = $(() => {
    Object.assign(store.playback, {
      ...store.playback,
      context: [second, secondUpcoming].map(readyPlaybackTrack),
      current: readyPlaybackTrack(second),
      currentContextIndex: 0,
      source: { kind: 'collection', label: 'Recently Played' },
    })
  })

  return (
    <div>
      <button id="swap-track" onClick$={swap}>
        Swap track
      </button>
      <Player />
      <Queue />
    </div>
  )
})

describe('playback drawer state', () => {
  it('shows useful local tags with units and leaves out unknown values', () => {
    const facts = trackFacts({ ...first, trackNumber: 3, trackTotal: 12, side: 2, bpm: 97, genre: 'Jazz' })
    expect(facts.recording).toEqual([
      { label: 'Released', value: '2026' },
      { label: 'Genre', value: 'Jazz' },
      { label: 'Track', value: '3 of 12' },
      { label: 'Disc', value: '2' },
      { label: 'Tempo', value: '97 BPM' },
    ])
    expect(facts.audio).toEqual([
      { label: 'Format', value: 'FLAC' },
      { label: 'Sample rate', value: '44.1 kHz' },
    ])
    expect(trackFacts({ ...first, codec: '', sampleRate: '0' }).audio).toEqual([])
  })

  it('prefers stream metadata, removes repeated credits and shows identical notes only once', () => {
    const facts = trackFacts(
      { ...first, codec: 'mov,mp4,m4a', date: '' },
      {
        albumArtist: first.artist,
        year: 1991,
        disc: null,
        genres: ['Fusion', ' Fusion '],
        studios: [],
        composers: ['Alice', 'Bob', 'Bob'],
        albumNotes: ' A live set. ',
        trackNotes: 'A live set.',
        audio: { codec: 'alac', sampleRate: 96000, bitRate: 1234000, bitDepth: 24, channels: 2 },
      }
    )
    expect(facts.recording.map((row) => row.value)).toEqual(['Alice, Bob', '1991', 'Fusion', '1 of 1', '1'])
    expect(facts.audio.map((row) => row.value)).toEqual(['ALAC', '96 kHz', '24 bit', '1234 kbps', 'Stereo'])
    expect(facts.notes).toEqual([{ label: 'Album notes', value: 'A live set.' }])
  })

  it('updates every metadata and upcoming field when the playback view changes', async () => {
    const { render, screen, userEvent } = await createDOM()
    await render(<Harness />)

    expect(screen.querySelector('.playback-track-title')?.textContent).toBe('Morning At Boma Park')
    expect(screen.querySelector('.playback-track-artist')?.textContent).toBe('Andreas Vollenweider')
    expect(screen.querySelector('.playback-track-album')?.textContent).toBe('Book Of Roses')
    expect(screen.querySelector('.playback-upcoming-title')?.textContent).toBe('The Grand Ball Of The Duljas')

    await userEvent('#swap-track', 'click')

    expect(screen.querySelector('.playback-track-title')?.textContent).toBe("It's In The Rain")
    expect(screen.querySelector('.playback-track-artist')?.textContent).toBe('Enya')
    expect(screen.querySelector('.playback-track-album')?.textContent).toBe('Amarantine')
    expect(screen.querySelector('.playback-upcoming-title')?.textContent).toBe('Amarantine')
  })

  it('updates volume throughout a drag without waiting for a change event', async () => {
    const { render, screen, userEvent } = await createDOM()
    await render(<Harness />)

    const slider = screen.querySelector<HTMLInputElement>('[aria-label="Volume"]')!
    const readout = screen.querySelector('[aria-label="Reset volume to 100 percent"]')!

    for (const volume of [25, 0, 64, 100]) {
      slider.value = String(volume)
      await userEvent(slider, 'input')

      expect(readout.textContent).toBe(String(volume))
      expect(slider.getAttribute('aria-valuetext')).toBe(`${volume} percent`)
      expect(slider.getAttribute('style')).toContain(`--range-progress: ${volume}%`)
    }
  })

  it('resets volume from the numeric control', async () => {
    const { render, screen, userEvent } = await createDOM()
    await render(<Harness />)

    const resetButton = screen.querySelector('[aria-label="Reset volume to 100 percent"]')
    expect(resetButton?.textContent).toBe('37')

    await userEvent(resetButton as Element, 'click')
    expect(resetButton?.textContent).toBe('100')
  })
})
