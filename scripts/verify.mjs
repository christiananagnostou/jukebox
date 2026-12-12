import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const npm = process.env.npm_execpath
const python = process.platform === 'win32' ? 'python' : 'python3'
const [spec, ...extra] = process.argv.slice(2)
if (extra.length || spec?.startsWith('-')) throw new Error('Usage: npm run verify [-- desktop-spec-filter]')

async function check(name, file, ...args) {
  const start = performance.now()
  try {
    const { stdout } = await run(file, args, { maxBuffer: 8 * 1024 * 1024 })
    const summary = stdout.split('\n').find((line) => /^\s*(?:Tests +\d+ passed|\d+ passed \()/.test(line))
    console.log(`✓ ${name} ${((performance.now() - start) / 1000).toFixed(1)}s ${summary?.trim() ?? ''}`)
  } catch (error) {
    console.error(`✗ ${name}\n${error.stdout ?? ''}${error.stderr ?? error.message}`)
    process.exitCode = 1
  }
}

const script = (name, ...args) => check(name, process.execPath, npm, 'run', name, ...args)
await Promise.all([
  ...['fmt.check', 'check:public-source', 'check:app-identity', 'check:desktop-security', 'test', 'build'].map((name) =>
    script(name)
  ),
  check('acceptance evidence', python, 'audits/2026-12-guidance/verify_acceptance.py', '--check-evidence'),
])
if (!process.exitCode && spec) await script('test.desktop', '--', spec, '--workers=2')
