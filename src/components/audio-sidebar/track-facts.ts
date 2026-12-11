import type { Song } from '~/App'
import type { JellyfinTrackDetails } from '~/jellyfin/model'

function names(values?: string[]) {
  return [...new Set(values?.map((name) => name.trim()).filter(Boolean))].join(', ')
}

function rows(fields: Record<string, string | false | undefined>) {
  return Object.entries(fields).flatMap(([label, value]) =>
    value && value.trim() ? [{ label, value: value.trim() }] : []
  )
}

export function trackFacts(song: Song, extra?: JellyfinTrackDetails) {
  const audio = extra?.audio
  const disc = extra?.disc || song.side
  const track =
    song.trackNumber > 0 &&
    String(song.trackNumber) + (song.trackTotal >= song.trackNumber ? ` of ${song.trackTotal}` : '')
  const year = song.date?.trim() || (extra?.year ? String(extra.year) : '')
  const albumArtist = extra?.albumArtist?.trim()
  const codec = (audio?.codec || song.codec || '').split(',')[0].trim().toUpperCase()
  const rate = audio?.sampleRate || Number(song.sampleRate)
  const channels = audio?.channels
  const albumNotes = extra?.albumNotes?.trim()
  const trackNotes = extra?.trackNotes?.trim()
  return {
    recording: rows({
      'Album artist': albumArtist !== song.artist && albumArtist,
      'Composed by': names(extra?.composers),
      Released: year,
      Genre: song.genre?.trim() || names(extra?.genres),
      Track: track,
      Disc: disc > 0 && String(disc),
      Tempo: song.bpm > 0 && `${song.bpm} BPM`,
      Studio: names(extra?.studios),
    }),
    audio: rows({
      Format: codec,
      'Sample rate': Number.isFinite(rate) && rate > 0 && `${rate / 1000} kHz`,
      'Bit depth': !!audio?.bitDepth && `${audio.bitDepth} bit`,
      'Bit rate': !!audio?.bitRate && `${Math.round(audio.bitRate / 1000)} kbps`,
      Channels: !!channels && (channels === 1 ? 'Mono' : channels === 2 ? 'Stereo' : String(channels)),
      Encoder: song.encoder,
    }),
    notes: rows({ 'Album notes': albumNotes, 'Track notes': trackNotes !== albumNotes && trackNotes }),
  }
}
