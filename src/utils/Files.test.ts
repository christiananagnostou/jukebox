import { describe, expect, it } from 'vitest'

import { isAudioFile } from './Files'

describe('file types', () => {
  it('recognizes every supported audio extension case-insensitively', () => {
    for (const extension of ['mp3', 'ogg', 'aac', 'flac', 'wav', 'm4a']) {
      expect(isAudioFile(`track.${extension}`)).toBe(true)
      expect(isAudioFile(`track.${extension.toUpperCase()}`)).toBe(true)
    }
  })

  it('rejects non-audio content and disguised extensions', () => {
    for (const file of ['cover.jpg', 'notes.md', 'archive.zip', 'video.mp4', 'track.mp3.bak', 'track', 'musicflac']) {
      expect(isAudioFile(file)).toBe(false)
    }
  })
})
