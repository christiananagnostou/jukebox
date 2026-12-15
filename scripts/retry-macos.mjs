import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const macJobs = ['Tauri (macos-15)', 'Tauri Rust checks (macos-15)']
const noRunner = 'The job was not acquired by Runner of type hosted even after multiple attempts'

function unassignedMac({ jobs, total_count }) {
  if (total_count !== jobs.length || jobs.some((job) => job.status !== 'completed')) return
  const failed = jobs.filter((job) => !['success', 'skipped'].includes(job.conclusion))
  if (failed.length !== 1) return
  const [job] = failed
  if (
    macJobs.includes(job.name) &&
    job.labels?.length === 1 &&
    job.labels[0] === 'macos-15' &&
    job.conclusion === 'cancelled' &&
    job.runner_id === 0 &&
    !job.runner_name &&
    job.steps?.length === 0
  ) {
    return job
  }
}

function currentHead(run, api) {
  if (run.event === 'push') return api('branches/master').commit.sha === run.head_sha

  // GitHub can omit pull_requests on the run. Resolve the open PR by its source and reject ambiguity.
  const owner = run.head_repository?.owner?.login
  if (!owner) return false
  const head = encodeURIComponent(`${owner}:${run.head_branch}`)
  const pulls = api(`pulls?state=open&head=${head}&per_page=2`)
  if (pulls.length !== 1) return false
  const [pr] = pulls
  if (run.pull_requests?.length) {
    const original = run.pull_requests.find(({ number }) => number === pr.number)
    if (!original || original.base?.sha !== pr.base?.sha) return false
  }
  return (
    pr.state === 'open' &&
    pr.created_at <= run.created_at &&
    pr.head.repo?.id === run.head_repository.id &&
    pr.head.ref === run.head_branch &&
    pr.head.sha === run.head_sha
  )
}

function firstFailure(run) {
  return run.status === 'completed' && run.conclusion === 'failure' && run.run_attempt === 1
}

export function retryMacJob(run, api) {
  if (run.path !== '.github/workflows/ci.yml' || !firstFailure(run)) return
  if (run.event !== 'pull_request' && !(run.event === 'push' && run.head_branch === 'master')) return

  const job = unassignedMac(api(`actions/runs/${run.id}/attempts/1/jobs?per_page=100`))
  if (!job) return

  // The capacity notice also appears on runs cancelled by a newer commit.
  const annotations = api(`check-runs/${job.id}/annotations?per_page=100`)
  const errors = annotations.filter((a) => a.annotation_level !== 'notice')
  if (errors.length !== 1 || errors[0].annotation_level !== 'failure' || errors[0].message !== noRunner) return
  if (!currentHead(run, api)) return

  // A newer CI run on the same SHA or a manual rerun also supersedes this attempt.
  const branch = encodeURIComponent(run.head_branch)
  const [latest] = api(`actions/workflows/ci.yml/runs?branch=${branch}&per_page=1`).workflow_runs
  if (latest?.id !== run.id || !firstFailure(latest)) return
  api(`actions/jobs/${job.id}/rerun`, 'POST')
  return job.id
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { workflow_run } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const job = retryMacJob(workflow_run, (path, method = 'GET') => {
    const endpoint = `repos/${process.env.GITHUB_REPOSITORY}/${path}`
    const result = execFileSync('gh', ['api', '--method', method, endpoint], { encoding: 'utf8' })
    if (method === 'GET') return JSON.parse(result)
  })
  console.log(job ? `Requested one retry for unassigned macOS job ${job}.` : 'No eligible macOS job to retry.')
}
