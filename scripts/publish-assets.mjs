import { readFile, readdir, rename, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'

// Cargo watches the entire published tree, including timestamps. Compare actual
// outputs so new imports and deleted chunks never require a cache-key update.
async function sameBuild(output, published) {
  try {
    const files = await readdir(output, { recursive: true, withFileTypes: true })
    if (files.length !== (await readdir(published, { recursive: true })).length) return false
    for (const file of files) {
      if (!file.isFile()) continue
      const path = join(file.parentPath, file.name)
      if (!(await readFile(path)).equals(await readFile(join(published, relative(output, path))))) return false
    }
    return true
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR') return false
    throw error
  }
}

export async function publishAssets(output, published) {
  if (await sameBuild(output, published)) {
    await rm(output, { recursive: true })
    return false
  }
  await rm(published, { recursive: true, force: true })
  await rename(output, published)
  return true
}
