import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

// PRs test the actual GitHub merge tree against its base. Include both halves
// of renames, even when GitHub's changed-files API would truncate the list.
export function needsNative(paths) {
  return (
    !paths.length ||
    paths.some((path) => !/^(?:src\/.*\.(?:ts|tsx|js|css)|tests\/(?:desktop|mobile)\/.*|README\.md)$/.test(path))
  )
}

export function nativeChecks(base) {
  if (!base || !/^[a-f0-9]{40}$/.test(base)) return true
  try {
    const files = execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'], {
      encoding: 'utf8',
    })
    return needsNative(files.split('\0').filter(Boolean))
  } catch {
    return true
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(`native=${nativeChecks(process.env.PR_BASE)}`)
}
