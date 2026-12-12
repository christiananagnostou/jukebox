import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { publishAssets } from './publish-assets.mjs'

it('leaves identical embedded assets untouched and replaces edited, renamed or stale files', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'jukebox-assets-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const output = join(root, 'staging')
  const published = join(root, 'published')
  async function build(name, content) {
    await mkdir(join(output, 'build'), { recursive: true })
    await writeFile(join(output, 'build', name), content)
    return publishAssets(output, published)
  }
  expect(await build('a.js', 'one')).toBe(true)
  const before = await stat(published)
  expect(await build('a.js', 'one')).toBe(false)
  expect((await stat(published)).mtimeMs).toBe(before.mtimeMs)
  expect(await build('a.js', 'two')).toBe(true)
  expect(await readFile(join(published, 'build/a.js'), 'utf8')).toBe('two')
  expect(await build('b.js', 'two')).toBe(true)
  await writeFile(join(published, 'build/stale.js'), 'stale')
  expect(await build('b.js', 'two')).toBe(true)
  expect(await readdir(join(published, 'build'))).toEqual(['b.js'])
})
