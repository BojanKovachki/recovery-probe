import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, realpath, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import {
  scanSource,
  scanSourceFindings,
} from '../../dist/tools/suspects/source.mjs'
import { scanForSuspects } from '../../dist/tools/suspects/scan.mjs'
import {
  sourceFiles,
  changedSourceFiles,
  lineChanges,
} from '../../dist/tools/suspects/files.mjs'

// The default import is the namespace scanSource takes, typed without its default.
const typescript = /** @type {Parameters<typeof scanSource>[0]} */ (
  /** @type {unknown} */ (ts)
)

const scan = (code, file = 'store.ts') =>
  scanSource(typescript, file, code).map(({ pattern, line, read }) => ({
    pattern,
    line,
    ...(read ? { read } : {}),
  }))

test('finds a failed read turned into an empty collection', () => {
  assert.deepEqual(
    scan(`async function update(item) {
  const files = (await listInstalledFiles(item)) ?? []
  return reconcile(files)
}`),
    [
      {
        pattern: 'UNKNOWN_AS_EMPTY',
        line: 2,
        read: 'listInstalledFiles(item)',
      },
    ],
  )
  assert.deepEqual(scan(`const rows = load().catch(() => [])`), [
    { pattern: 'UNKNOWN_AS_EMPTY', line: 1, read: 'load()' },
  ])
  assert.deepEqual(
    scan(`async function rows() {
  try {
    return await load()
  } catch {
    return []
  }
}`),
    [{ pattern: 'UNKNOWN_AS_EMPTY', line: 5, read: 'load()' }],
  )
})

test('finds an empty collection stored on a failure path', () => {
  // As in a store that treats an unexpected answer as "no rooms".
  assert.deepEqual(
    scan(`api.getAll().then((r) => {
  if (Array.isArray(r)) {
    setSelf({ data: r })
  } else {
    setSelf({ data: [], isLoading: false })
  }
})`),
    [{ pattern: 'UNKNOWN_AS_EMPTY', line: 5, read: 'api.getAll()' }],
  )
  assert.deepEqual(
    scan(`async function refresh() {
  try {
    setItems(await load())
  } catch (error) {
    setState({ items: [] })
  }
}`),
    [{ pattern: 'UNKNOWN_AS_EMPTY', line: 5, read: 'load()' }],
  )
})

test('finds a read whose failure is only logged', () => {
  assert.deepEqual(
    scan(`fetchFriends()
  .then((friends) => setSelf((state) => merge(state, friends)))
  .catch(logFetchError)`),
    [{ pattern: 'FAILURE_ONLY_LOGGED', line: 3, read: 'fetchFriends()' }],
  )
  assert.deepEqual(
    scan(`async function load() {
  try {
    const rows = await fetchRows()
    setRows(rows)
  } catch (error) {
    console.error(error)
  }
}`),
    [{ pattern: 'FAILURE_ONLY_LOGGED', line: 5, read: 'fetchRows()' }],
  )
})

test('leaves code that keeps "unknown" apart or handles the failure', () => {
  for (const code of [
    // A real default, or keeping "unknown" as undefined, is not "empty".
    `const name = (await load()) ?? 'Unknown'`,
    `const rows = load().catch(() => undefined)`,
    // An action that only toggles a flag stores nothing it read.
    `save().then(() => setSaving(false)).catch(logError)`,
    `async function send() {
  try {
    await save()
    setSaved(true)
  } catch (error) {
    log(error)
  }
}`,
    // The failure is handled, not only logged.
    `load().then((rows) => setRows(rows)).catch((error) => { log(error); setError(error) })`,
    // Timers are not state.
    `try { await load() } catch { setTimeout(() => {}, 0) }`,
  ])
    assert.deepEqual(scan(code), [], code)
})

test('skips a line marked as reviewed', () => {
  assert.deepEqual(
    scan(`// recovery-probe-ignore: an empty cache is a cache miss
const cache = (await readCache()) ?? {}`),
    [],
  )
})

test('reads TSX', () => {
  assert.deepEqual(
    scan(
      `const View = () => <List rows={rows} />
const rows = (await load()) ?? []`,
      'View.tsx',
    ).map((s) => s.pattern),
    ['UNKNOWN_AS_EMPTY'],
  )
})

test('lists source files, leaving dependencies, build output, tests and declarations out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'recovery-probe-suspects-'))
  try {
    for (const path of [
      'src/store.ts',
      'src/view.tsx',
      'src/store.test.ts',
      'src/types.d.ts',
      'src/__tests__/helper.ts',
      'node_modules/lib/index.js',
      'dist/store.js',
      'README.md',
    ]) {
      await mkdir(join(root, path, '..'), { recursive: true })
      await writeFile(join(root, path), '')
    }
    const names = (files) =>
      files.map((file) => file.slice(root.length + 1).replaceAll('\\', '/'))
    assert.deepEqual(names(await sourceFiles([root])).sort(), [
      'src/store.ts',
      'src/view.tsx',
    ])
    assert.deepEqual(
      names(await sourceFiles([root], { includeTests: true })).sort(),
      [
        'src/__tests__/helper.ts',
        'src/store.test.ts',
        'src/store.ts',
        'src/view.tsx',
      ],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('lists the source files a branch changed, uncommitted and untracked ones included', async () => {
  const root = await mkdtemp(join(tmpdir(), 'recovery-probe-changed-'))
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  try {
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@example.test')
    git('config', 'user.name', 'Test')
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src/old.ts'), 'export const a = 1\n')
    await writeFile(join(root, 'src/same.ts'), 'export const b = 1\n')
    git('add', '.')
    git('commit', '-q', '-m', 'start')
    await writeFile(join(root, 'src/old.ts'), 'export const a = 2\n')
    await writeFile(join(root, 'src/new.ts'), 'export const c = 1\n')
    // Git quotes names like these unless it lists them NUL-separated.
    await writeFile(join(root, 'src/äpfel.ts'), 'export const d = 1\n')
    await writeFile(join(root, 'src/same.ts'), 'export const b = 2\n')
    git('mv', 'src/same.ts', 'src/größe.ts')
    const changed = await changedSourceFiles('main', { cwd: join(root, 'src') })
    assert.deepEqual(
      changed
        .map((file) => file.replaceAll('\\', '/').split('/').at(-1))
        .sort(),
      ['größe.ts', 'new.ts', 'old.ts', 'äpfel.ts'],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a suspect an ignore comment dismisses is kept aside, with the comment and its reason', () => {
  /** @type {[string, [number, object]][]} */
  const cases = [
    [
      '// recovery-probe-ignore: an empty cache is a cache miss\nconst cache = (await readCache()) ?? {}',
      [2, { line: 1, reason: 'an empty cache is a cache miss' }],
    ],
    [
      'const rows = load().catch(() => []) /* recovery-probe-ignore: rows are optional */',
      [1, { line: 1, reason: 'rows are optional' }],
    ],
    [
      '// recovery-probe-ignore\nconst rows = load().catch(() => [])',
      [2, { line: 1 }],
    ],
    [
      '// recovery-probe-ignore:   \nconst rows = load().catch(() => [])',
      [2, { line: 1 }],
    ],
  ]
  for (const [code, dismissed] of cases) {
    const { suspects, ignored } = scanSourceFindings(
      typescript,
      'store.ts',
      code,
    )
    assert.deepEqual(suspects, [], code)
    assert.deepEqual(
      ignored.map(({ line, ignore }) => [line, ignore]),
      [dismissed],
      code,
    )
  }
})

test('on changed lines, the scan says whether the change made each dismissal: a new or edited comment, or a new line under an old one', async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'recovery-probe-ignored-')),
  )
  const git = (/** @type {string[]} */ ...args) =>
    execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  const previous = process.cwd()
  try {
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@example.test')
    git('config', 'user.name', 'Test')
    git('config', 'core.autocrlf', 'false')
    await mkdir(join(root, 'src'))
    await writeFile(
      join(root, 'src/store.ts'),
      [
        '// recovery-probe-ignore: reviewed',
        'export const a = (load) => load().catch(() => [])',
        '// recovery-probe-ignore: also reviewed',
        'export const keep = 1',
        '',
      ].join('\n'),
    )
    git('add', '.')
    git('commit', '-q', '-m', 'start')
    await writeFile(
      join(root, 'src/store.ts'),
      [
        '// recovery-probe-ignore: reviewed',
        'export const a = (read) => read().catch(() => [])',
        '// recovery-probe-ignore: also reviewed',
        'export const b = (load) => load().catch(() => [])',
        'export const keep = 1',
        '// recovery-probe-ignore: new',
        'export const c = (load) => load().catch(() => [])',
        'export const d = (load) => load().catch(() => [])',
        '',
      ].join('\n'),
    )
    await writeFile(
      join(root, 'src/fresh.ts'),
      '// recovery-probe-ignore: fresh\nexport const e = (load) => load().catch(() => [])\n',
    )
    const lines = (await lineChanges('main', { cwd: root })).get(
      join(root, 'src', 'store.ts'),
    )
    assert.notEqual(lines, true)
    assert.deepEqual(
      lines === true || !lines
        ? lines
        : { changed: [...lines.changed], added: [...lines.added] },
      { changed: [2, 4, 6, 7, 8], added: [4, 6, 7, 8] },
      'an edited line is changed, an inserted one added too',
    )
    process.chdir(root)
    const scan = await scanForSuspects({
      changedSince: 'main',
      changedLinesOnly: true,
    })
    assert.deepEqual(
      scan.suspects.map(({ file, line }) => `${file}:${line}`),
      ['src/store.ts:8'],
    )
    assert.deepEqual(
      (scan.ignored ?? [])
        .map(({ file, line, ignore }) => [`${file}:${line}`, ignore])
        .sort(),
      [
        ['src/fresh.ts:2', { line: 1, reason: 'fresh', addedByChange: true }],
        [
          'src/store.ts:2',
          { line: 1, reason: 'reviewed', addedByChange: false },
        ],
        [
          'src/store.ts:4',
          { line: 3, reason: 'also reviewed', addedByChange: true },
        ],
        ['src/store.ts:7', { line: 6, reason: 'new', addedByChange: true }],
      ],
    )
  } finally {
    process.chdir(previous)
    await rm(root, { recursive: true, force: true })
  }
})
