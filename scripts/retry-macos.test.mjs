import { expect, it } from 'vitest'
import { retryMacJob } from './retry-macos.mjs'

function fixture() {
  const run = {
    id: 42,
    path: '.github/workflows/ci.yml',
    status: 'completed',
    conclusion: 'failure',
    run_attempt: 1,
    event: 'pull_request',
    head_branch: 'feature/a&b',
    head_sha: 'abc',
    head_repository: { id: 7, owner: { login: 'author' } },
    pull_requests: [],
    created_at: '2026-01-02T00:00:00Z',
  }
  const pr = {
    number: 12,
    state: 'open',
    created_at: '2026-01-01T00:00:00Z',
    base: { sha: 'base' },
    head: { repo: { id: 7 }, ref: run.head_branch, sha: run.head_sha },
  }
  const job = {
    id: 123,
    name: 'Tauri (macos-15)',
    labels: ['macos-15'],
    status: 'completed',
    conclusion: 'cancelled',
    steps: [],
    runner_id: 0,
    runner_name: '',
  }
  const other = { status: 'completed', conclusion: 'success' }
  const jobs = { total_count: 2, jobs: [other, job] }
  const annotations = [
    {
      annotation_level: 'failure',
      message: 'The job was not acquired by Runner of type hosted even after multiple attempts',
    },
    {
      annotation_level: 'notice',
      message: 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.',
    },
  ]
  const latest = { ...run }
  const pulls = [pr]
  const master = { commit: { sha: run.head_sha } }
  const responses = {
    'actions/runs/42/attempts/1/jobs?per_page=100': jobs,
    'check-runs/123/annotations?per_page=100': annotations,
    'pulls?state=open&head=author%3Afeature%2Fa%26b&per_page=2': pulls,
    'branches/master': master,
    'actions/workflows/ci.yml/runs?branch=feature%2Fa%26b&per_page=1': { workflow_runs: [latest] },
    'actions/workflows/ci.yml/runs?branch=master&per_page=1': { workflow_runs: [latest] },
  }
  const writes = []
  const execute = () => {
    retryMacJob(run, (path, method = 'GET') => {
      if (method !== 'GET') writes.push([method, path])
      else {
        expect(responses).toHaveProperty([path])
        return responses[path]
      }
    })
    return writes
  }
  return { run, job, jobs, other, annotations, pr, pulls, latest, master, execute }
}

it('retries only the unassigned job once for either Mac check on a current PR or master push', () => {
  for (const name of ['Tauri (macos-15)', 'Tauri Rust checks (macos-15)']) {
    for (const event of ['push', 'pull_request']) {
      const { run, job, execute } = fixture()
      job.name = name
      if (event === 'push') Object.assign(run, { event, head_branch: 'master' })
      expect(execute()).toEqual([['POST', 'actions/jobs/123/rerun']])
    }
  }
})

it('matches the linked PR when GitHub supplies it', () => {
  const { run, execute } = fixture()
  run.pull_requests.push({ number: 12, base: { sha: 'base' } })
  expect(execute()).toEqual([['POST', 'actions/jobs/123/rerun']])
})

it.each([
  ['manual cancellation', ({ run }) => (run.conclusion = 'cancelled')],
  ['another workflow', ({ run }) => (run.path = '.github/workflows/other.yml')],
  ['manual dispatch', ({ run }) => (run.event = 'workflow_dispatch')],
  ['another attempt', ({ run }) => (run.run_attempt = 2)],
  ['non-master push', ({ run }) => (run.event = 'push')],
  ['test failure', ({ job }) => (job.conclusion = 'failure')],
  ['started step', ({ job }) => job.steps.push({ name: 'Set up job' })],
  ['assigned runner', ({ job }) => (job.runner_id = 1)],
  ['wrong platform', ({ job }) => (job.labels = ['ubuntu-latest'])],
  ['unknown job', ({ job }) => (job.name = 'Other (macos-15)')],
  ['another failure', ({ other }) => (other.conclusion = 'failure')],
  ['multiple cancellations', ({ other }) => (other.conclusion = 'cancelled')],
  ['unfinished jobs', ({ other }) => (other.status = 'in_progress')],
  ['incomplete results', ({ jobs }) => jobs.total_count++],
  ['capacity notice alone', ({ annotations }) => annotations.shift()],
  [
    'superseded with capacity notice',
    ({ annotations }) => (annotations[0].message = 'Canceling since a higher priority waiting request exists'),
  ],
  ['extra error', ({ annotations }) => annotations.push({ annotation_level: 'failure', message: 'Other error' })],
  ['closed PR', ({ pulls }) => pulls.pop()],
  ['ambiguous PR', ({ pulls, pr }) => pulls.push(pr)],
  ['different PR', ({ run }) => run.pull_requests.push({ number: 99 })],
  ['changed base', ({ run }) => run.pull_requests.push({ number: 12, base: { sha: 'old' } })],
  ['reused branch', ({ pr }) => (pr.created_at = '2026-01-03T00:00:00Z')],
  ['different fork', ({ pr }) => (pr.head.repo.id = 8)],
  ['new PR commit', ({ pr }) => (pr.head.sha = 'def')],
  [
    'new master commit',
    ({ run, master }) => {
      Object.assign(run, { event: 'push', head_branch: 'master' })
      master.commit.sha = 'def'
    },
  ],
  ['new run of the same commit', ({ latest }) => (latest.id = 43)],
  ['manual retry already started', ({ latest }) => (latest.run_attempt = 2)],
  ['already recovered', ({ latest }) => (latest.conclusion = 'success')],
])('does not retry on %s', (_, change) => {
  const data = fixture()
  change(data)
  expect(data.execute()).toEqual([])
})
