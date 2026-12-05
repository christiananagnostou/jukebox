import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cwd = process.argv[2] ?? fileURLToPath(new URL('.', import.meta.url))
const tone = [
  '-hide_banner',
  '-loglevel',
  'error',
  '-y',
  '-f',
  'lavfi',
  '-i',
  'sine=frequency=440:sample_rate=48000:duration=0.25',
  '-ac',
  '2',
  '-c:a',
]
for (const codec of [
  ['libmp3lame', '-b:a', '128k', 'tone.mp3'],
  ['aac', '-b:a', '128k', 'tone-aac.m4a'],
  ['flac', 'tone.flac'],
  ['vorbis', '-strict', 'experimental', '-q:a', '4', 'tone.ogg'],
  ['alac', 'tone-alac.m4a'],
]) {
  execFileSync('ffmpeg', [...tone, ...codec], { cwd, stdio: 'inherit' })
}
