export function isAudioFile(filename: string): boolean {
  return /\.(mp3|ogg|aac|flac|wav|m4a)$/i.test(filename)
}
