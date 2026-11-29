import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyPolicy } from '../../dist/tools/verify.mjs'

const cli = fileURLToPath(
  new URL('../../bin/recovery-probe.mjs', import.meta.url),
)

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  })

/**
 * Logs which side ran it, from its checkout's folder name. It fails when the MARKER file says
 * `fail`, hangs on the base when it says `slow-base`, and otherwise exits with status.txt.
 */
const STATUS = `import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
const side = basename(process.cwd())
appendFileSync(process.env.RUNS_LOG, side + '\\n')
const marker = existsSync(process.env.MARKER) ? readFileSync(process.env.MARKER, 'utf8') : ''
if (marker === 'fail') process.exit(1)
if (marker === 'slow-base' && side === 'base') await new Promise((done) => setTimeout(done, 10000))
process.exit(Number(readFileSync('status.txt', 'utf8')))
`

/**
 * A repository whose policy has one project check, committed on main and pushed. The check's
 * limit is generous unless a test needs the base to run out of time.
 */
async function project({ timeoutMs = 30000 } = {}) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'recovery-probe-base-')),
  )
  const repo = join(root, 'repo')
  const files = {
    'recovery-probe.policy.json': JSON.stringify({
      schema: 'recovery-probe/policy@1',
      env: ['RUNS_LOG', 'MARKER', 'EXTRA'],
      projectChecks: [
        {
          id: 'status',
          command: ['node', 'checks/status.mjs'],
          timeoutMs,
        },
      ],
      ignore: ['status.txt', 'notes.txt'],
    }),
    'recovery-probe.registry.json': JSON.stringify({ scenarios: [] }),
    'checks/status.mjs': STATUS,
    'status.txt': '0',
  }
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true })
    await writeFile(join(repo, path), text)
  }
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'core.autocrlf', 'false')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'base')
  git(root, 'init', '-q', '--bare', 'remote.git')
  git(repo, 'remote', 'add', 'origin', join(root, 'remote.git'))
  git(repo, 'push', '-q', 'origin', 'main')
  return {
    root,
    repo,
    runs: join(root, 'runs.log'),
    marker: join(root, 'marker.txt'),
  }
}

const TEST_ENV = ['CI', 'RUNS_LOG', 'MARKER', 'EXTRA']

/** Runs `work` in the repository with the check's log and marker set, then removes everything. */
async function inside(setup, work) {
  const previous = process.cwd()
  const saved = TEST_ENV.map((name) => [name, process.env[name]])
  delete process.env.CI
  delete process.env.EXTRA
  process.env.RUNS_LOG = setup.runs
  process.env.MARKER = setup.marker
  process.chdir(setup.repo)
  try {
    return await work()
  } finally {
    process.chdir(previous)
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    await rm(setup.root, { recursive: true, force: true, maxRetries: 5 })
  }
}

const verify = () =>
  verifyPolicy({ policy: 'recovery-probe.policy.json', base: 'main' })

/** The sides the check ran on since the last call, in order. */
function sidesRan(setup) {
  let seen = 0
  return async () => {
    const lines = existsSync(setup.runs)
      ? (await readFile(setup.runs, 'utf8')).trim().split('\n')
      : []
    const since = lines.slice(seen)
    seen = lines.length
    return since
  }
}

const statusClaim = (result) =>
  result.claims.find(({ id }) => id === 'project/status')

test('a later verify in the same process reuses the base while the candidate passes', async () => {
  const setup = await project()
  await inside(setup, async () => {
    const ran = sidesRan(setup)
    // What an earlier process kept doesn't count, and goes when this one first verifies here.
    const earlier = join(
      setup.repo,
      '.recovery-probe',
      'verify',
      'base-results',
      'earlier',
    )
    await mkdir(earlier, { recursive: true })
    const first = await verify()
    assert.deepEqual(await ran(), ['base', 'candidate'])
    assert.deepEqual(first.baseResults, { reused: [], rerun: [] })
    assert.equal(existsSync(earlier), false)

    const second = await verify()
    assert.deepEqual(await ran(), ['candidate'])
    const claim = statusClaim(second)
    assert.equal(claim.outcome, 'VERIFIED')
    assert.equal(claim.baseline.comparison, 'STILL_PASSING')
    assert.equal(claim.baseline.reusedFrom.run, first.run.id)
    assert.deepEqual(second.baseResults, {
      reused: ['project/status'],
      rerun: [],
    })
    const base = claim.execution.attempts.find((a) => a.side === 'base')
    assert.equal(base.reusedFrom, first.run.id)
    // The reused base's log is in this run's folder, matching its evidence hash.
    const evidence = claim.evidence.find(({ path }) => path === base.log)
    const bytes = await readFile(
      join(setup.repo, '.recovery-probe', 'verify', evidence.path),
    )
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      evidence.sha256,
    )
  })
})

test('a candidate that fails gets a fresh base run before it is classified', async () => {
  const setup = await project()
  await inside(setup, async () => {
    const ran = sidesRan(setup)
    await verify()
    await ran()
    await writeFile('status.txt', '1')
    const failing = await verify()
    assert.deepEqual(await ran(), ['candidate', 'base'])
    const claim = statusClaim(failing)
    assert.deepEqual(
      [claim.outcome, claim.reason, claim.baseline.rerun],
      ['FAILED', 'NEW_FAILURE', true],
    )
    assert.equal(claim.baseline.reusedFrom, undefined)
    assert.deepEqual(failing.baseResults, {
      reused: [],
      rerun: ['project/status'],
    })
  })
})

test('a base that starts failing between verifies is caught by the fresh base run', async () => {
  const setup = await project()
  await inside(setup, async () => {
    const ran = sidesRan(setup)
    await verify()
    await ran()
    // Nothing the fingerprint covers changes: only what the check reads outside the repository.
    await writeFile(setup.marker, 'fail')
    const result = await verify()
    assert.deepEqual(await ran(), ['candidate', 'base'])
    const claim = statusClaim(result)
    // Comparing with the kept passing base would have said NEW_FAILURE, a defect the change didn't make.
    assert.deepEqual(
      [claim.reason, claim.baseline.comparison, result.exitCode],
      ['FAILING_ON_BOTH', 'FAILING_ON_BOTH', 2],
    )
  })
})

test('a new base commit, or a changed value a command gets, runs the base again', async () => {
  const setup = await project()
  await inside(setup, async () => {
    const ran = sidesRan(setup)
    // Set from the start, so changing it changes a value, not which variables there are.
    process.env.EXTRA = 'one value'
    await verify()
    await ran()
    await writeFile('notes.txt', 'a new base commit\n')
    git(setup.repo, 'add', 'notes.txt')
    git(setup.repo, 'commit', '-q', '-m', 'notes')
    git(setup.repo, 'push', '-q', 'origin', 'main')
    const newBase = await verify()
    assert.deepEqual(await ran(), ['base', 'candidate'])
    assert.deepEqual(newBase.baseResults.reused, [])

    process.env.EXTRA = 'another value'
    await verify()
    assert.deepEqual(await ran(), ['base', 'candidate'])
  })
})

test('an incomplete base is never kept', async () => {
  // The base hangs for 10 s, past this limit.
  const setup = await project({ timeoutMs: 4000 })
  await inside(setup, async () => {
    const ran = sidesRan(setup)
    await writeFile(setup.marker, 'slow-base')
    const slow = await verify()
    assert.equal(statusClaim(slow).baseline.status, 'timed-out')
    await ran()
    await rm(setup.marker)
    await verify()
    assert.deepEqual(await ran(), ['base', 'candidate'])
  })
})

test('separate CLI runs share no base result: a session is one process', async () => {
  const setup = await project()
  await inside(setup, async () => {
    const ran = sidesRan(setup)
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env }
    delete env.CI
    for (let i = 0; i < 2; i++) {
      const run = spawnSync(
        process.execPath,
        [
          cli,
          'verify',
          '--policy',
          'recovery-probe.policy.json',
          '--base',
          'main',
        ],
        { cwd: setup.repo, env, encoding: 'utf8' },
      )
      assert.notEqual(run.status, 3, run.stderr)
      assert.deepEqual(await ran(), ['base', 'candidate'], `run ${i + 1}`)
    }
  })
})
