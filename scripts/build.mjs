import { spawn } from 'node:child_process'
import { parseArgs } from 'node:util'
import { build } from 'vite'

const { mode, 'desktop-only': desktopOnly } = parseArgs({
  options: { mode: { type: 'string' }, 'desktop-only': { type: 'boolean' } },
}).values
const npm = process.env.npm_execpath
if (!npm) throw new Error('Run the build with npm run build.')

function runScript(script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [npm, 'run', script], { stdio: 'inherit' })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`npm run ${script} failed (${signal ?? code})`))
    })
  })
}

async function buildDesktop() {
  await build({ mode })
  await build({ configFile: 'adapters/static/vite.config.ts', mode })
}

const tasks = await Promise.allSettled([
  buildDesktop(),
  ...(desktopOnly ? [] : [runScript('build.mobile'), runScript('build.types'), runScript('lint')]),
])
const failure = tasks.find((task) => task.status === 'rejected')
if (failure) throw failure.reason
