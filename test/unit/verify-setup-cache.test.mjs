import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyPolicy } from '../../dist/tools/verify.mjs'
import {
  hashFiles,
  storeFiles,
} from '../../dist/tools/verify/install-store.mjs'
import {
  inParallel,
  renameInto,
  snapshot,
} from '../../dist/tools/verify/install-tree.mjs'

const cli = fileURLToPath(
  new URL('../../bin/recovery-probe.mjs', import.meta.url),
)

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  })

/** Folders deep enough that the file in them passes 260 characters inside any checkout. */
const DEEP = Array.from(
  { length: 12 },
  (_, i) => `segment-${String(i).padStart(2, '0')}-xxxxxxxxxx`,
)

/** More files with the same content than NTFS lets one file have links: 1023. */
const SAME_FILES = 1030

/**
 * A stand-in for npm: `--version` prints tools/version.txt, and `ci` installs what a real install
 * can leave on Windows (a path past 260 characters, a name with spaces, a junction into the
 * checkout) and elsewhere (an executable file, and one with its content that isn't), plus where it ran, and counts itself in
 * FAKE_NPM_LOG. FAKE_NPM_FLAVOR=many adds SAME_FILES files with the same content.
 */
const FAKE_NPM = `const fs = require('fs')
const path = require('path')
const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log(fs.readFileSync(path.join(__dirname, 'version.txt'), 'utf8').trim())
  process.exit(0)
}
const lock = fs.existsSync('package-lock.json')
  ? JSON.parse(fs.readFileSync('package-lock.json', 'utf8'))
  : { packages: { '': { version: '0.0.0' } } }
// ci starts clean; install keeps what's already there, as npm does.
if (args[0] === 'ci') fs.rmSync('node_modules', { recursive: true, force: true })
const write = (file, text) => fs.existsSync(file) || fs.writeFileSync(file, text)
const link = (to, file) => fs.existsSync(file) || fs.symlinkSync(to, file, 'junction')
fs.mkdirSync('node_modules/dep', { recursive: true })
write('node_modules/dep/index.js', 'module.exports = ' + JSON.stringify(lock.packages[''].version))
write('node_modules/dep/origin.txt', process.cwd())
write('node_modules/dep/a file with spaces.txt', 'spaces')
write('node_modules/dep/empty.txt', '')
write('node_modules/dep/tool.sh', '#!/bin/sh\\n')
fs.chmodSync('node_modules/dep/tool.sh', 0o755)
write('node_modules/dep/tool-source.txt', '#!/bin/sh\\n')
if (process.env.FAKE_NPM_FLAVOR === 'many') {
  fs.mkdirSync('node_modules/same', { recursive: true })
  for (let i = 0; i < ${SAME_FILES}; i++) write('node_modules/same/' + i + '.txt', 'same')
}
const deep = path.join('node_modules', 'deep', ...${JSON.stringify(DEEP)})
fs.mkdirSync(deep, { recursive: true })
write(path.join(deep, 'deep-file.txt'), 'deep')
link(path.resolve('packages', 'ws'), path.join('node_modules', 'ws'))
if (process.env.FAKE_NPM_OUTSIDE)
  link(process.env.FAKE_NPM_OUTSIDE, path.join('node_modules', 'outside'))
if (process.env.FAKE_NPM_LOG) fs.appendFileSync(process.env.FAKE_NPM_LOG, process.cwd() + '\\n')
`

/** Passes when the install is whole, its executable can run, and its link points into this checkout. */
const INSTALLED = `import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
const problems = []
for (const file of ['node_modules/dep/index.js', 'node_modules/dep/a file with spaces.txt', 'node_modules/dep/empty.txt',
  join('node_modules', 'deep', ...${JSON.stringify(DEEP)}, 'deep-file.txt')])
  if (!existsSync(file)) problems.push(file + ' is missing')
// Windows has no execute bits.
if (process.platform !== 'win32' && !(statSync('node_modules/dep/tool.sh').mode & 0o111))
  problems.push('node_modules/dep/tool.sh lost its execute bits')
const viaLink = readFileSync('node_modules/ws/name.txt', 'utf8')
if (viaLink !== readFileSync('packages/ws/name.txt', 'utf8'))
  problems.push('the workspace link points to another checkout: ' + viaLink)
if (problems.length) {
  console.log(problems.join('\\n'))
  process.exit(1)
}
`

/**
 * Fails if another check's new files came back, then makes some, as caches do. Editing an
 * installed file in place, as patching tools do, must fail: the files are read-only links.
 */
const MUTATE = `import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
if (existsSync('node_modules/.cache')) {
  console.log("another check's new files came back")
  process.exit(1)
}
mkdirSync('node_modules/.cache')
try {
  appendFileSync('node_modules/dep/index.js', '// edited')
  console.log('an installed file could be changed')
  process.exit(1)
} catch (error) {
  if (!['EPERM', 'EACCES'].includes(error.code)) throw error
}
`

/** With copies, an installed file can be edited, and another side's edit never shows. */
const MUTATE_COPY = `import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync('node_modules/dep/index.js', '// edited')
if (readFileSync('node_modules/dep/index.js', 'utf8').endsWith('// edited// edited')) {
  console.log("another side's edit came back")
  process.exit(1)
}
`

/** Fails if any of the files with the same content can be edited: links and copies alike are read-only. */
const SAME_READ_ONLY = `import { appendFileSync, readdirSync } from 'node:fs'
for (const name of readdirSync('node_modules/same'))
  try {
    appendFileSync('node_modules/same/' + name, 'x')
    console.log(name + ' could be changed')
    process.exit(1)
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error
  }
`

/** Fails, naming the folder, when the install was made in another one. */
const ORIGIN = `import { readFileSync } from 'node:fs'
const origin = readFileSync('node_modules/dep/origin.txt', 'utf8')
if (origin !== process.cwd()) {
  console.log('installed in ' + origin)
  process.exit(1)
}
`

const lockfile = (version = '1.0.0', extra = {}) =>
  JSON.stringify({
    name: 'fixture',
    version,
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'fixture', version }, ...extra },
  })

/** @param {{ setup?: string[][], checks?: string[] }} [options] */
const policyOf = ({ setup, checks = ['installed'] } = {}) =>
  JSON.stringify({
    schema: 'recovery-probe/policy@1',
    setup: setup ?? [['node', 'tools/npm-cli.js', 'ci', '--ignore-scripts']],
    env: ['FAKE_NPM_LOG', 'FAKE_NPM_FLAVOR', 'FAKE_NPM_OUTSIDE'],
    projectChecks: checks.map((id) => ({
      id,
      command: ['node', `checks/${id}.mjs`],
      timeoutMs: 30000,
    })),
    ignore: ['packages/**', 'tools/**', 'notes.txt'],
  })

/** Writes `files` into `repo`; a null leaves that file out. */
const writeAll = async (repo, files) => {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) continue
    await mkdir(dirname(join(repo, path)), { recursive: true })
    await writeFile(join(repo, path), text)
  }
}

/**
 * A repository whose policy installs with the stand-in npm, committed on main and pushed. The
 * working tree changes packages/ws/name.txt, so a link left pointing at the base's checkout fails
 * the installed check.
 */
async function project(files = {}) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'recovery-probe-setup-')),
  )
  const repo = join(root, 'repo')
  await writeAll(repo, {
    'recovery-probe.policy.json': policyOf(),
    'recovery-probe.registry.json': JSON.stringify({ scenarios: [] }),
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0' }),
    'package-lock.json': lockfile(),
    'tools/npm-cli.js': FAKE_NPM,
    'tools/version.txt': '10.0.0-fake',
    'checks/installed.mjs': INSTALLED,
    'checks/mutate.mjs': MUTATE,
    'checks/mutate-copy.mjs': MUTATE_COPY,
    'checks/same-read-only.mjs': SAME_READ_ONLY,
    'checks/origin.mjs': ORIGIN,
    'packages/ws/name.txt': 'base',
    ...files,
  })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'core.autocrlf', 'false')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'base')
  git(root, 'init', '-q', '--bare', 'remote.git')
  git(repo, 'remote', 'add', 'origin', join(root, 'remote.git'))
  git(repo, 'push', '-q', 'origin', 'main')
  await writeFile(join(repo, 'packages/ws/name.txt'), 'candidate')
  const cache = join(root, 'cache')
  const installs = join(root, 'installs.log')
  return { root, repo, cache, installs }
}

/** Variables the tests set, put back after each one. */
const TEST_ENV = [
  'CI',
  'FAKE_NPM_LOG',
  'FAKE_NPM_FLAVOR',
  'FAKE_NPM_OUTSIDE',
  'HOME',
  'USERPROFILE',
  'RECOVERY_PROBE_SETUP_CACHE',
  'RECOVERY_PROBE_SETUP_COPIES',
]

/** Runs `work` inside the repository with the stand-in's log set, then removes everything. */
async function inside(setup, work) {
  const previous = process.cwd()
  const saved = TEST_ENV.map((name) => [name, process.env[name]])
  for (const name of [
    'CI',
    'FAKE_NPM_FLAVOR',
    'FAKE_NPM_OUTSIDE',
    'RECOVERY_PROBE_SETUP_CACHE',
    'RECOVERY_PROBE_SETUP_COPIES',
  ])
    delete process.env[name]
  process.env.FAKE_NPM_LOG = setup.installs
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

let runs = 0

/**
 * A verification with the setup cache. Each gets its own run folder, so no base result from an
 * earlier run in this process is reused: these tests are about installs, and the base sets up too.
 */
const verify = (setup, options = {}) =>
  verifyPolicy({
    policy: 'recovery-probe.policy.json',
    base: 'main',
    setupCache: setup.cache,
    directory: join(setup.root, `run-${++runs}`),
    ...options,
  })

const installsOf = async ({ installs }) =>
  existsSync(installs)
    ? (await readFile(installs, 'utf8')).trim().split('\n').length
    : 0

const modes = (result) => {
  const { base, candidate } = result.environment.setup
  return [base.mode, candidate.mode]
}

/** What happened in the cache on each side, which says why a side didn't reuse an install. */
const cacheNotes = (name, result) => {
  const { base, candidate } = result.environment.setup
  return `${name}: ${JSON.stringify({ base: base.cache, candidate: candidate.cache })}`
}

const fileModes = (result) => {
  const { base, candidate } = result.environment.setup
  return [base.files, candidate.files]
}

const outcomes = (result) =>
  Object.fromEntries(result.claims.map((claim) => [claim.id, claim.outcome]))

/** The cache's entries, not its store of files: none when nothing was ever saved there. */
const entriesOf = async (cache) =>
  existsSync(cache)
    ? (await readdir(cache, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && entry.name !== 'files')
        .map((entry) => entry.name)
    : []

/** The content hash an entry's manifest has for each file. */
const hashesOf = async (cache, id) =>
  JSON.parse(await readFile(join(cache, id, 'manifest.json'), 'utf8')).hashes

/** Every file the store keeps, by its hash; an executable one's name has -x after it. */
const storedHashes = async (cache) =>
  existsSync(join(cache, 'files'))
    ? (
        await Promise.all(
          (await readdir(join(cache, 'files'))).map((folder) =>
            readdir(join(cache, 'files', folder)),
          ),
        )
      )
        .flat()
        .map((name) => name.replace(/-x$/, ''))
    : []

test('a later verify restores the earlier install instead of installing, with the same outcome', async () => {
  const setup = await project()
  await inside(setup, async () => {
    const first = await verify(setup)
    assert.equal(outcomes(first)['project/installed'], 'VERIFIED')
    // The candidate's key equals the base's, so it restores the base's install in the same run.
    assert.deepEqual(modes(first), ['fresh', 'reused'])
    assert.deepEqual(first.environment.setup.base.cache, ['saved'])
    assert.equal(await installsOf(setup), 1)

    const second = await verify(setup)
    assert.deepEqual(modes(second), ['reused', 'reused'])
    assert.equal(await installsOf(setup), 1)
    assert.deepEqual(outcomes(second), outcomes(first))
    assert.equal(second.verdict, first.verdict)
    const { base, candidate } = second.environment.setup
    assert.equal(base.key, first.environment.setup.base.key)
    assert.equal(candidate.key, base.key)
    assert.ok(Number.isInteger(base.durationMs) && base.durationMs >= 0)
  })
})

test('the key is the hash of what the install depends on, Node and the platform included', async () => {
  const setup = await project()
  await inside(setup, async () => {
    const { base } = (await verify(setup)).environment.setup
    const node = execFileSync('node', ['--version'], { encoding: 'utf8' })
    assert.equal(base.keyInputs.node, node.trim())
    assert.equal(base.keyInputs.platform, `${process.platform}-${process.arch}`)
    assert.equal(base.keyInputs.packageManager, 'npm 10.0.0-fake')
    assert.deepEqual(Object.keys(base.keyInputs.files), [
      'package-lock.json',
      'package.json',
    ])
    const id = (inputs) =>
      createHash('sha256')
        .update(JSON.stringify(inputs))
        .digest('hex')
        .slice(0, 16)
    assert.equal(base.key, id(base.keyInputs))
    for (const field of ['node', 'platform'])
      assert.notEqual(
        id({ ...base.keyInputs, [field]: 'other' }),
        base.key,
        field,
      )
  })
})

test('any change to what the install depends on means a fresh install', async () => {
  const setup = await project()
  await inside(setup, async () => {
    // A home of its own, so user configuration is the test's, never the machine's.
    const home = join(setup.root, 'home')
    await mkdir(home)
    process.env.HOME = home
    process.env.USERPROFILE = home
    // Set from the start, so changing it changes a value, not which variables there are.
    process.env.FAKE_NPM_FLAVOR = 'one'
    await verify(setup)
    /** @type {[string, () => Promise<void>, () => Promise<void>][]} */
    const candidateChanges = [
      [
        'the lockfile',
        () => writeFile('package-lock.json', lockfile('2.0.0')),
        () => writeFile('package-lock.json', lockfile()),
      ],
      [
        'a manifest',
        () =>
          writeFile('package.json', JSON.stringify({ name: 'fixture', x: 1 })),
        () =>
          writeFile(
            'package.json',
            JSON.stringify({ name: 'fixture', version: '1.0.0' }),
          ),
      ],
      [
        'package-manager configuration',
        () => writeFile('.npmrc', 'omit=dev\n'),
        () => rm('.npmrc'),
      ],
      [
        "the package manager's version",
        () => writeFile('tools/version.txt', '10.0.1-fake'),
        () => writeFile('tools/version.txt', '10.0.0-fake'),
      ],
    ]
    for (const [name, change, undo] of candidateChanges) {
      await change()
      const result = await verify(setup)
      assert.deepEqual(
        modes(result),
        ['reused', 'fresh'],
        cacheNotes(name, result),
      )
      assert.notEqual(
        result.environment.setup.candidate.key,
        result.environment.setup.base.key,
        name,
      )
      await undo()
    }

    await writeFile(join(home, '.npmrc'), 'registry=https://example.test/\n')
    const userConfig = await verify(setup)
    assert.deepEqual(
      modes(userConfig),
      ['fresh', 'reused'],
      cacheNotes('user configuration', userConfig),
    )

    process.env.FAKE_NPM_FLAVOR = 'other'
    const value = await verify(setup)
    assert.deepEqual(
      modes(value),
      ['fresh', 'reused'],
      cacheNotes('a value', value),
    )

    const command = ['node', 'tools/npm-cli.js', 'ci', '--ignore-scripts', '-q']
    await writeFile(
      'recovery-probe.policy.json',
      policyOf({ setup: [command] }),
    )
    git(setup.repo, 'commit', '-q', '-am', 'another setup command')
    git(setup.repo, 'push', '-q', 'origin', 'main')
    const last = await verify(setup)
    assert.deepEqual(
      modes(last),
      ['fresh', 'reused'],
      cacheNotes('the setup command', last),
    )
    // Eight installs were saved; the cache keeps the three used most recently, and only the
    // stored files they name.
    const kept = await entriesOf(setup.cache)
    assert.equal(kept.length, 3, kept.join(', '))
    assert.ok(kept.includes(last.environment.setup.base.key))
    const named = new Set()
    for (const id of kept)
      for (const hash of Object.values(await hashesOf(setup.cache, id)))
        named.add(hash)
    assert.deepEqual(new Set(await storedHashes(setup.cache)), named)
  })
})

test('installed files are read-only links to the store, the fresh side included; new files stay with each side', async () => {
  const setup = await project({
    'recovery-probe.policy.json': policyOf({ checks: ['mutate'] }),
  })
  await inside(setup, async () => {
    const first = await verify(setup)
    assert.equal(outcomes(first)['project/mutate'], 'VERIFIED')
    assert.deepEqual(modes(first), ['fresh', 'reused'])
    assert.deepEqual(fileModes(first), ['linked', 'linked'])
    const second = await verify(setup)
    assert.equal(outcomes(second)['project/mutate'], 'VERIFIED')
    assert.deepEqual(modes(second), ['reused', 'reused'])
    assert.equal(second.environment.setup.base.cache, undefined)
    assert.equal(await installsOf(setup), 1)
  })
})

test('with copies, each side can edit its own files, and no edit reaches the store', async () => {
  const setup = await project({
    'recovery-probe.policy.json': policyOf({ checks: ['mutate-copy'] }),
  })
  await inside(setup, async () => {
    const first = await verify(setup, { setupCopies: true })
    assert.equal(outcomes(first)['project/mutate-copy'], 'VERIFIED')
    assert.deepEqual(fileModes(first), ['copied', 'copied'])
    // Each run places files its own way, whichever way the install was saved.
    const linked = await verify(setup)
    assert.deepEqual(modes(linked), ['reused', 'reused'])
    assert.deepEqual(fileModes(linked), ['linked', 'linked'])
    process.env.RECOVERY_PROBE_SETUP_COPIES = '1'
    const copied = await verify(setup)
    assert.equal(outcomes(copied)['project/mutate-copy'], 'VERIFIED')
    assert.deepEqual(modes(copied), ['reused', 'reused'])
    assert.deepEqual(fileModes(copied), ['copied', 'copied'])
  })
})

test('stored files are collected only while no other run is saving', async () => {
  const setup = await project()
  await inside(setup, async () => {
    // Another run's save may have stored files that no manifest names yet.
    const stray = join(setup.cache, 'files', 'ab', `ab${'0'.repeat(62)}`)
    await mkdir(dirname(stray), { recursive: true })
    await writeFile(stray, 'stored by a save in progress')
    await mkdir(join(setup.cache, '.saving-other'))
    await verify(setup)
    assert.ok(existsSync(stray))
    await rm(join(setup.cache, '.saving-other'), { recursive: true })
    await writeFile('package-lock.json', lockfile('2.0.0'))
    assert.deepEqual(modes(await verify(setup)), ['reused', 'fresh'])
    assert.ok(!existsSync(stray))
  })
})

test('file work in parallel stops at a failure, and throws once the work under way has finished', async () => {
  let running = 0
  const started = []
  const work = inParallel([...Array(40).keys()], async (i) => {
    started.push(i)
    running++
    await new Promise((done) => setTimeout(done, i === 0 ? 0 : 50))
    running--
    if (i === 0) throw new Error('the first item failed')
  })
  await assert.rejects(work, /the first item failed/)
  assert.equal(running, 0)
  assert.ok(started.length < 40, started.join(', '))
})

test('files with the same content copied into the store at the same time are stored whole, once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rp-store-'))
  try {
    const checkout = join(root, 'checkout')
    await mkdir(checkout)
    // Big enough that one copy is still being written when the other starts.
    const content = Buffer.alloc(4 * 1024 * 1024, 7)
    await writeFile(join(checkout, 'a.bin'), content)
    await writeFile(join(checkout, 'b.bin'), content)
    const entries = await snapshot(checkout, ['a.bin', 'b.bin'])
    const hashes = await hashFiles(checkout, entries)
    const cache = join(root, 'cache')
    const stored = storeFiles(cache, checkout, {
      entries,
      hashes,
      copies: true,
    })
    assert.equal(await stored, 'copied')
    assert.deepEqual(await storedHashes(cache), [hashes['a.bin']])
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('a file installed more often than one file can be linked is copied past the limit, read-only too', async () => {
  const setup = await project({
    'recovery-probe.policy.json': policyOf({
      checks: ['installed', 'same-read-only'],
    }),
  })
  await inside(setup, async () => {
    process.env.FAKE_NPM_FLAVOR = 'many'
    const result = await verify(setup)
    assert.deepEqual(modes(result), ['fresh', 'reused'])
    assert.deepEqual(result.environment.setup.base.cache, ['saved'])
    const { 'project/installed': installed, 'project/same-read-only': same } =
      outcomes(result)
    assert.deepEqual([installed, same], ['VERIFIED', 'VERIFIED'])
  })
})

test("setup that can run scripts, or isn't an install, always runs fresh", async () => {
  /** @type {[string, Record<string, string>, RegExp][]} */
  const cases = [
    [
      'a project install script',
      {
        'recovery-probe.policy.json': policyOf({
          setup: [['node', 'tools/npm-cli.js', 'ci']],
        }),
        'package.json': JSON.stringify({
          name: 'fixture',
          scripts: { postinstall: 'node x.js' },
        }),
      },
      /package\.json runs "postinstall"/,
    ],
    [
      'a dependency with an install script',
      {
        'recovery-probe.policy.json': policyOf({
          setup: [['node', 'tools/npm-cli.js', 'ci']],
        }),
        'package-lock.json': lockfile('1.0.0', {
          'node_modules/dep': { version: '1.0.0', hasInstallScript: true },
        }),
      },
      /node_modules\/dep has an install script/,
    ],
    [
      'another command',
      {
        'recovery-probe.policy.json': policyOf({
          setup: [
            ['node', 'tools/npm-cli.js', 'ci'],
            ['node', '-e', '1'],
          ],
        }),
      },
      /node -e 1 isn't a package manager's install/,
    ],
    [
      'no lockfile',
      { 'package-lock.json': null },
      /no package-lock\.json or npm-shrinkwrap\.json is committed/,
    ],
  ]
  for (const [name, files, reason] of cases) {
    const setup = await project(files)
    await inside(setup, async () => {
      await verify(setup)
      const { base, candidate } = (await verify(setup)).environment.setup
      assert.deepEqual([base.mode, candidate.mode], ['fresh', 'fresh'], name)
      assert.match(base.notReusable, reason, name)
      assert.equal(await installsOf(setup), 4, name)
    })
  }
  const scriptsOff = await project({
    'recovery-probe.policy.json': policyOf({
      setup: [['node', 'tools/npm-cli.js', 'ci']],
    }),
  })
  await inside(scriptsOff, async () => {
    const result = await verify(scriptsOff)
    assert.deepEqual(modes(result), ['fresh', 'reused'], 'no scripts anywhere')
  })
})

test('an install with a link out of the checkout is never saved', async () => {
  const setup = await project()
  await inside(setup, async () => {
    const outside = join(setup.root, 'outside')
    await mkdir(outside)
    process.env.FAKE_NPM_OUTSIDE = outside
    const result = await verify(setup)
    assert.deepEqual(modes(result), ['fresh', 'fresh'])
    assert.match(
      result.environment.setup.base.cache.join(' '),
      /not saved: node_modules\/outside links outside the checkout/,
    )
    assert.deepEqual(await entriesOf(setup.cache), [])
  })
})

test('a damaged or partial cache entry is discarded, and the side installs fresh', async () => {
  const setup = await project()
  await inside(setup, async () => {
    await verify(setup)
    const [id] = await entriesOf(setup.cache)
    const hash = (await hashesOf(setup.cache, id))['node_modules/dep/index.js']
    const stored = join(setup.cache, 'files', hash.slice(0, 2), hash)
    await chmod(stored, 0o644)
    await appendFile(stored, 'x')
    const damaged = await verify(setup)
    assert.deepEqual(modes(damaged), ['fresh', 'reused'])
    assert.match(
      damaged.environment.setup.base.cache.join(' '),
      /discarded a cached install: a stored file changed.*saved/,
    )
    assert.equal(outcomes(damaged)['project/installed'], 'VERIFIED')
    assert.equal(await installsOf(setup), 2)

    await rm(join(setup.cache, id, 'manifest.json'))
    const partial = await verify(setup)
    assert.deepEqual(modes(partial), ['fresh', 'reused'])
    assert.equal(await installsOf(setup), 3)
    assert.deepEqual(await entriesOf(setup.cache), [id])

    // The restored install must match its manifest, even when every stored file is intact.
    const manifestFile = join(setup.cache, id, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'))
    manifest.entries.find(([path]) => path === 'node_modules/dep/index.js')[2]++
    await writeFile(manifestFile, JSON.stringify(manifest))
    const mismatched = await verify(setup)
    assert.deepEqual(modes(mismatched), ['fresh', 'reused'])
    assert.match(
      mismatched.environment.setup.base.cache.join(' '),
      /doesn't match its manifest/,
    )

    // A save never links its checkout to a stored file that changed.
    await chmod(stored, 0o644)
    await appendFile(stored, 'x')
    await rm(join(setup.cache, id, 'manifest.json'))
    const resaved = await verify(setup)
    assert.deepEqual(modes(resaved), ['fresh', 'fresh'])
    assert.match(
      resaved.environment.setup.base.cache.join(' '),
      /not saved: a stored file changed/,
    )
    assert.equal(outcomes(resaved)['project/installed'], 'VERIFIED')
  })
})

test('a restore hashes a stored file again only when its size or time changed after the save', async () => {
  const setup = await project()
  await inside(setup, async () => {
    await verify(setup)
    const storedFile = async () => {
      const [id] = await entriesOf(setup.cache)
      const hashes = await hashesOf(setup.cache, id)
      const hash = hashes['node_modules/dep/index.js']
      return join(setup.cache, 'files', hash.slice(0, 2), hash)
    }
    const found = (name, result) => {
      assert.deepEqual(
        modes(result),
        ['fresh', 'reused'],
        cacheNotes(name, result),
      )
      assert.match(
        result.environment.setup.base.cache.join(' '),
        /discarded a cached install: a stored file changed/,
      )
    }

    let stored = await storedFile()
    const text = await readFile(stored, 'utf8')
    await chmod(stored, 0o644)
    await writeFile(
      stored,
      text.replace(/./, (c) => (c === 'a' ? 'b' : 'a')),
    )
    found('same size, written later', await verify(setup))

    stored = await storedFile()
    const { atime, mtime } = statSync(stored)
    await chmod(stored, 0o644)
    await appendFile(stored, 'x')
    await utimes(stored, atime, mtime)
    found('time set back, size changed', await verify(setup))

    // Only POSIX can make a file unreadable to its owner: an unchanged stored file isn't read.
    if (process.platform !== 'win32' && process.getuid() !== 0) {
      await chmod(await storedFile(), 0o000)
      const unread = await verify(setup)
      assert.deepEqual(
        modes(unread),
        ['reused', 'reused'],
        cacheNotes('unread', unread),
      )
      assert.equal(outcomes(unread)['project/installed'], 'VERIFIED')
    }
  })
})

test('a check that names where a reused install was made runs again after a fresh install', async () => {
  // npm install keeps files that are already there, so the reused install must go first.
  const setup = await project({
    'recovery-probe.policy.json': policyOf({
      setup: [['node', 'tools/npm-cli.js', 'install', '--ignore-scripts']],
      checks: ['origin'],
    }),
  })
  await inside(setup, async () => {
    const result = await verify(setup)
    const claim = result.claims.find(({ id }) => id === 'project/origin')
    assert.equal(claim.outcome, 'VERIFIED')
    assert.match(claim.gaps.join(' '), /SETUP_REUSE_RETRIED: origin failed/)
    const { candidate } = result.environment.setup
    assert.equal(candidate.mode, 'fresh')
    assert.match(candidate.retried, /origin failed with the reused install/)
    const retried = claim.execution.attempts.filter(
      (attempt) => attempt.side === 'candidate',
    )
    assert.deepEqual(
      retried.map((attempt) => [attempt.exitCode, attempt.afterFreshSetup]),
      [
        [1, undefined],
        [0, true],
      ],
    )
    assert.equal(claim.evidence.length, 3)
    assert.equal(await installsOf(setup), 2)

    const later = (await verify(setup)).environment.setup
    assert.match(
      later.base.notReusable,
      /an earlier run stopped reusing this install/,
    )
  })
})

/** Runs the CLI's verify in `repo`, resolving with its exit code. */
const verifyInCli = (setup, repo) =>
  new Promise((resolve, reject) => {
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, FAKE_NPM_LOG: setup.installs }
    delete env.CI
    const child = spawn(
      process.execPath,
      [
        cli,
        'verify',
        '--policy',
        'recovery-probe.policy.json',
        '--base',
        'main',
        '--setup-cache',
        setup.cache,
      ],
      { cwd: repo, env, stdio: 'ignore' },
    )
    child.on('error', reject)
    child.on('exit', resolve)
  })

test('two verifies at the same time share the cache safely', async () => {
  const one = await project()
  const two = await project()
  await inside(one, async () => {
    try {
      const shared = { ...one, installs: join(one.root, 'installs.log') }
      const codes = await Promise.all([
        verifyInCli(shared, one.repo),
        verifyInCli(shared, two.repo),
      ])
      assert.equal(codes[0], codes[1])
      const summaries = await Promise.all(
        [one.repo, two.repo].map(async (repo) =>
          JSON.parse(
            await readFile(
              join(repo, '.recovery-probe', 'verify', 'summary.json'),
              'utf8',
            ),
          ),
        ),
      )
      for (const summary of summaries) {
        assert.equal(
          summary.claims.find(({ id }) => id === 'project/installed').outcome,
          'VERIFIED',
        )
        assert.equal(summary.environment.setup.candidate.mode, 'reused')
      }
      const names = await entriesOf(one.cache)
      assert.equal(names.length, 1, names.join(', '))
      // The entry that's left restores whole: a third run reuses it on both sides.
      assert.deepEqual(modes(await verify(one)), ['reused', 'reused'])
    } finally {
      await rm(two.root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
})

test('saving an entry waits out a file held open in it, as a virus scanner does on Windows', async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'recovery-probe-rename-')),
  )
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const from = join(root, 'saving')
  await mkdir(from)
  const held = await open(join(from, 'file.txt'), 'w')
  setTimeout(() => void held.close(), 250)
  assert.equal(await renameInto(from, join(root, 'entry')), true)
  assert.ok(existsSync(join(root, 'entry', 'file.txt')))

  await mkdir(join(root, 'other'))
  await writeFile(join(root, 'other', 'file.txt'), '')
  assert.equal(
    await renameInto(join(root, 'other'), join(root, 'entry')),
    false,
  )
})

test('reuse is off unless a folder is named, by the flag or the variable', async () => {
  const setup = await project()
  await inside(setup, async () => {
    const off = await verifyPolicy({
      policy: 'recovery-probe.policy.json',
      base: 'main',
    })
    assert.deepEqual(modes(off), ['fresh', 'fresh'])
    assert.match(off.environment.setup.base.notReusable, /setup reuse is off/)

    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, RECOVERY_PROBE_SETUP_CACHE: setup.cache }
    delete env.CI
    const viaVariable = spawnSync(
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
    assert.notEqual(viaVariable.status, 3, viaVariable.stderr)
    const summary = JSON.parse(
      await readFile(
        join(setup.repo, '.recovery-probe', 'verify', 'summary.json'),
        'utf8',
      ),
    )
    assert.deepEqual(modes(summary), ['fresh', 'reused'])
    assert.equal((await entriesOf(setup.cache)).length, 1)
  })
  const usage = spawnSync(
    process.execPath,
    [cli, 'verify', '--setup-cache', 'x'],
    { encoding: 'utf8' },
  )
  assert.equal(usage.status, 3)
  assert.match(usage.stderr, /--setup-cache goes with --policy/)
})

test("where the store can't link files into the checkouts, it copies them", async (t) => {
  // On Linux, /dev/shm is another filesystem than the temporary folder, so links fail there.
  const shm = '/dev/shm'
  if (
    process.platform !== 'linux' ||
    !existsSync(shm) ||
    statSync(shm).dev === statSync(tmpdir()).dev
  )
    return t.skip('needs the cache on another filesystem than the checkouts')
  const setup = await project()
  const cache = await mkdtemp(join(shm, 'recovery-probe-cache-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  await inside(setup, async () => {
    const result = await verify({ ...setup, cache })
    const { base, candidate } = result.environment.setup
    assert.deepEqual(
      [base.files, candidate.mode, candidate.files],
      ['copied', 'reused', 'copied'],
    )
    assert.equal(outcomes(result)['project/installed'], 'VERIFIED')
  })
})
