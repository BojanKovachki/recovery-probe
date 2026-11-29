import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { freePort } from '../../dist/core/ports.mjs'
import { verifyPolicy } from '../../dist/tools/verify.mjs'

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  })

const scenario = (name, steps) => ({
  name,
  kind: 'failure-path',
  paths: ['src/items.js'],
  check: ['observe', '--config', 'checks/items.json', '--steps', steps],
  behavior: `What ${name} shows.`,
  expectation: `The items list keeps its content (${name}).`,
})

const report = (problems) => ({
  schemaVersion: 1,
  operator: {
    steps: [
      { index: 1, kind: 'expect', name: 'items-visible', status: 'done' },
    ],
  },
  evidence: {
    schema: 'recovery-probe/evidence@1',
    workflow: 'observe',
    complete: true,
    gaps: [],
    problems,
    outcomes: [],
    checked: [''],
  },
})

/** A repository whose policy launches its app on each side, committed on main and pushed. */
async function project(port) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'recovery-probe-base-app-')),
  )
  const repo = join(root, 'repo')
  const url = `http://127.0.0.1:${port}/`
  const files = {
    'recovery-probe.policy.json': JSON.stringify({
      schema: 'recovery-probe/policy@1',
      runs: 1,
      claims: [
        {
          id: 'items-keep-content',
          failurePath: 'items-fail',
          normalPath: 'items-ok',
          assertions: ['items-visible'],
          app: 'web',
        },
      ],
      apps: {
        web: {
          launch: ['node', 'server.mjs', String(port)],
          url,
          ready: { url, timeoutMs: 20000 },
        },
      },
      ignore: ['notes.txt'],
    }),
    'recovery-probe.registry.json': JSON.stringify({
      scenarios: [
        scenario('items-fail', 'checks/items-fail-steps.json'),
        scenario('items-ok', 'checks/items-ok-steps.json'),
      ],
    }),
    'checks/items.json': JSON.stringify({ url }),
    'checks/items-fail-steps.json':
      '[{"expect": {"text": "Items"}, "name": "items-visible"}]\n',
    'checks/items-ok-steps.json':
      '[{"expect": {"text": "Items"}, "name": "items-visible"}]\n',
    'server.mjs': `import { createServer } from 'node:http'
createServer((_, response) => response.end('<title>Items</title>Items')).listen(Number(process.argv[2]), '127.0.0.1')
`,
    'src/items.js': 'export const items = []\n',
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
  return { root, repo }
}

/** Stands in for the scenario runs: counts them by side, and reports a defect where asked. */
function runner() {
  const calls = { base: 0, candidate: 0 }
  let defectOn = ''
  return {
    calls,
    failCandidate: () => (defectOn = 'candidate'),
    async run(args) {
      const folder = args[args.indexOf('--out') + 1]
      const side = folder.includes(`${sep}policy${sep}base${sep}`)
        ? 'base'
        : 'candidate'
      calls[side]++
      await mkdir(folder, { recursive: true })
      const problems =
        side === defectOn
          ? [{ code: 'CONTENT_LOST', severity: 'defect', summary: 'lost' }]
          : []
      await writeFile(
        join(folder, 'report.json'),
        JSON.stringify(report(problems)),
      )
      return { exitCode: problems.length ? 1 : 0, output: 'observed\n' }
    },
  }
}

test("a behavior claim's base is reused while the candidate passes, and launched again when it doesn't", async (t) => {
  const setup = await project(await freePort())
  const previous = process.cwd()
  const ci = process.env.CI
  delete process.env.CI
  process.chdir(setup.repo)
  t.after(async () => {
    process.chdir(previous)
    if (ci !== undefined) process.env.CI = ci
    await rm(setup.root, { recursive: true, force: true, maxRetries: 5 })
  })
  const fake = runner()
  const verify = () =>
    verifyPolicy({
      policy: 'recovery-probe.policy.json',
      base: 'main',
      runCommand: fake.run,
    })
  const claimOf = (result) =>
    result.claims.find(({ id }) => id === 'behavior/items-keep-content')

  const first = await verify()
  assert.deepEqual(fake.calls, { base: 2, candidate: 2 })

  const second = await verify()
  assert.deepEqual(
    fake.calls,
    { base: 2, candidate: 4 },
    'the base app is not launched again',
  )
  assert.equal(claimOf(second).baseline.reusedFrom.run, first.run.id)
  assert.deepEqual(second.baseResults.reused, ['behavior/items-keep-content'])
  assert.equal(claimOf(second).outcome, claimOf(first).outcome)
  // The reused base's reports are back in this run's folder for the comparison.
  const reused = claimOf(second).execution.attempts.filter((a) => a.reusedFrom)
  assert.equal(reused.length, 2)
  for (const attempt of reused)
    await readFile(
      join(setup.repo, '.recovery-probe', 'verify', attempt.report),
    )

  fake.failCandidate()
  const third = await verify()
  assert.deepEqual(fake.calls, { base: 4, candidate: 6 })
  assert.equal(claimOf(third).baseline.rerun, true)
  assert.deepEqual(third.baseResults.rerun, ['behavior/items-keep-content'])
  assert.equal(claimOf(third).reason, 'NEW_FAILURE')
})
