import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
const targets = process.argv.slice(2).map((target) => resolve(target))
const temporaryRoot = resolve(tmpdir())

if (!targets.length) {
  console.error('Usage: npm run check:bundle-portability -- <file-or-directory> [...]')
  process.exit(2)
}

const normalizedTemporaryRoot = temporaryRoot.replaceAll('\\', '/').replace(/\/$/, '')
const isGenericTemporaryRoot =
  ['/tmp', '/private/tmp', '/var/tmp'].includes(normalizedTemporaryRoot) ||
  /^[a-z]:\/(?:windows\/)?temp$/i.test(normalizedTemporaryRoot)

const forbiddenRoots = [
  ['builder home directory', homedir()],
  ['project checkout', projectRoot],
  ['Cargo home directory', process.env.CARGO_HOME],
  ['Rustup home directory', process.env.RUSTUP_HOME],
  ['temporary build directory', isGenericTemporaryRoot ? undefined : temporaryRoot],
]
  .filter(([, path]) => path)
  .flatMap(([label, path]) => {
    const resolved = resolve(path)
    return [
      [label, Buffer.from(resolved)],
      [label, Buffer.from(resolved.replaceAll('\\', '/'))],
    ]
  })

function filesWithin(target) {
  if (!existsSync(target)) {
    throw new Error(`Bundle portability target does not exist: ${relative(projectRoot, target)}`)
  }
  if (/^rw\.\d+\..+\.dmg$/.test(basename(target))) return []
  const stat = lstatSync(target)
  if (stat.isSymbolicLink()) return []
  if (stat.isFile()) return [target]
  if (!stat.isDirectory()) return []
  return readdirSync(target, { withFileTypes: true }).flatMap((entry) => filesWithin(resolve(target, entry.name)))
}

// linuxdeploy rewrites the plugin's RPATH. Verify just the read-only span
// containing Tauri CLI 2.13.1's five Cargo paths, then scan every other byte.
const upstreamPathSpans = new Set([
  'b265bb2544d3b3710e8b4607adb77f5d97c30ba603c858374eaea5ac9b73c05c', // x86_64
  'b70404a01399d4a950d9bb9f3f14070416ae99f05fc4fbb2f4008702bb53675c', // aarch64
])

function maskUpstreamPaths(content) {
  const first = content.indexOf(homedir())
  if (first < 0) return
  const lastSource = '/src/element.rs'
  const last = content.indexOf(lastSource, first)
  if (last < 0) return
  const end = last + lastSource.length
  const digest = createHash('sha256').update(content.subarray(first, end)).digest('hex')
  if (upstreamPathSpans.has(digest)) content.fill(0, first, end)
}

const violations = []
const files = [...new Set(targets.flatMap(filesWithin))]
for (const file of files) {
  const content = readFileSync(file)
  if (basename(file) === 'libgsttauriasset.so') maskUpstreamPaths(content)
  for (const [label, needle] of forbiddenRoots) {
    if (needle.length && content.indexOf(needle) !== -1) {
      violations.push(`${relative(projectRoot, file)}: embeds ${label}`)
      break
    }
  }
}

if (violations.length) {
  console.error('Bundle portability check failed:')
  for (const violation of violations) console.error(`- ${violation}`)
  console.error('Build through npm run tauri so compiler paths are remapped.')
  process.exitCode = 1
} else {
  console.log(`Bundle portability check passed (${files.length} files).`)
}
