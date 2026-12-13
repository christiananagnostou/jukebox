import { expect, it, vi } from 'vitest'

import type { Song, Store } from '~/App'

import { useLibraryImporter } from './useLibraryImporter'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

function importer(files: string[]) {
  const store = { sync: {}, libraryCatalog: { refreshKey: 0 } } as Store
  let active = 0
  let peak = 0
  let saved: Song[] = []
  invoke.mockReset().mockImplementation(async (command, args) => {
    if (command === 'classify_import_paths') return { directories: [], files }
    if (command === 'upsert_songs') {
      saved = args.songs
      return
    }
    if (command !== 'get_metadata') throw new Error('Unexpected command ' + command)
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    if (args.filePath === 'broken.flac') throw new Error('Invalid audio')
    return { id: args.filePath, file: 'Été.flac', trackNumber: 3, side: 2, visualsPath: 'cover.jpg' }
  })
  const { importPaths } = useLibraryImporter(store)
  return { run: () => importPaths(files), peak: () => peak, saved: () => saved, store }
}

it('starts four metadata workers without per-file path calls and commits the selection in order once', async () => {
  const paths = Array.from({ length: 4096 }, (_, i) => 'Music/' + i + '.flac')
  const batch = importer(paths)
  await expect(batch.run()).resolves.toEqual({ imported: paths.length, folders: 0, errors: [] })
  expect(invoke).toHaveBeenCalledTimes(paths.length + 2)
  expect(batch.peak()).toBe(4)
  expect(batch.saved().map((song) => song.path)).toEqual(paths)
  expect(batch.store.sync).toMatchObject({ status: 'idle', processed: paths.length, total: paths.length })
})

it('preserves native names, duplicate paths, artwork and file errors while skipping non-audio', async () => {
  const path = 'C:\\Music\\Été.flac'
  const batch = importer([path, 'broken.flac', 'readme.txt', path])
  await expect(batch.run()).resolves.toEqual({ imported: 2, folders: 0, errors: ['broken.flac: Invalid audio'] })
  expect(batch.saved()).toHaveLength(2)
  for (const song of batch.saved()) {
    expect(song).toMatchObject({
      path,
      file: 'Été.flac',
      trackNumber: 3,
      side: 2,
      visualsPath: 'cover.jpg',
      favorRating: 0,
      startTime: 0,
    })
  }
  expect(invoke).toHaveBeenCalledTimes(5)
  expect(batch.store.sync).toMatchObject({ status: 'error', processed: 3, total: 3 })
})
