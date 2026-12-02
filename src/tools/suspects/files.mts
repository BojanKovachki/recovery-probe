import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const SOURCE = /\.[cm]?[jt]sx?$/
const DECLARATION = /\.d\.[cm]?ts$/
export const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.git',
  '.next',
  '.recovery-probe',
])
const TEST_FILE =
  /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|[\\/])(?:__tests__|__mocks__)[\\/]/

export const isScannable = (path: string, includeTests: boolean) =>
  SOURCE.test(path) &&
  !DECLARATION.test(path) &&
  (includeTests || !TEST_FILE.test(path))

/** The source files under the given files and directories. */
export async function sourceFiles(
  paths: string[],
  { includeTests = false }: { includeTests?: boolean } = {},
): Promise<string[]> {
  const files: string[] = []
  const walk = async (path: string) => {
    if ((await stat(path)).isFile()) {
      if (isScannable(path, includeTests)) files.push(path)
      return
    }
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name))
          await walk(join(path, entry.name))
      } else if (
        entry.isFile() &&
        isScannable(join(path, entry.name), includeTests)
      )
        files.push(join(path, entry.name))
    }
  }
  for (const path of paths) await walk(path)
  return files
}

const run = (cwd: string, args: string[]) =>
  promisify(execFile)('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 })

/** The non-empty lines a Git command prints. */
export const git = (cwd: string, args: string[]) =>
  run(cwd, args).then(({ stdout }) => stdout.split('\n').filter(Boolean))

/**
 * The paths a Git command prints with -z: NUL-separated, so none is quoted or escaped,
 * whatever its characters.
 */
export const gitPaths = (cwd: string, args: string[]) =>
  run(cwd, [...args, '-z']).then(({ stdout }) =>
    stdout.split('\0').filter(Boolean),
  )

/** Files Git neither tracks nor ignores, relative to the repository root. */
export const untrackedFiles = (cwd: string) =>
  gitPaths(cwd, ['ls-files', '--others', '--exclude-standard', '--full-name'])

// Relative to cwd, so paths keep its spelling, such as a Windows short name.
export const repositoryRoot = async (cwd: string) =>
  resolve(cwd, (await git(cwd, ['rev-parse', '--show-cdup']))[0] ?? '')

/** Source files changed since `ref` in the Git work tree around `cwd`, including uncommitted and untracked ones. */
export async function changedSourceFiles(
  ref: string,
  {
    cwd = process.cwd(),
    includeTests = false,
  }: { cwd?: string; includeTests?: boolean } = {},
): Promise<string[]> {
  const root = await repositoryRoot(cwd)
  const changed = new Set([
    ...(await gitPaths(cwd, [
      'diff',
      '--name-only',
      '--diff-filter=ACMR',
      ref,
    ])),
    ...(await untrackedFiles(cwd)),
  ])
  return [...changed]
    .map((path) => resolve(root, path))
    .filter((path) => isScannable(path, includeTests) && existsSync(path))
}

/** A file's added and edited lines, and among them those a hunk only added, replacing none. */
export interface LineChanges {
  changed: Set<number>
  added: Set<number>
}

/** The new lines a hunk header covers, and whether the hunk only adds them, replacing none. */
function hunkOf(header: string) {
  const match = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header)
  if (!match) return { lines: [], onlyAdded: false }
  const [, removed = '1', start, count = '1'] = match
  return {
    lines: Array.from({ length: Number(count) }, (_, i) => Number(start) + i),
    onlyAdded: removed === '0',
  }
}

/** The added and edited lines of a zero-context diff, by absolute path. */
function diffLines(diff: string[], root: string) {
  const files = new Map<string, LineChanges | true>()
  let lines: LineChanges | undefined
  // "+++ " names the file only in a file header, never in a hunk.
  let inHeader = false
  for (const line of diff) {
    if (line.startsWith('diff --git ')) inHeader = true
    else if (inHeader && line.startsWith('+++ b/')) {
      lines = { changed: new Set(), added: new Set() }
      files.set(resolve(root, line.slice('+++ b/'.length)), lines)
    } else if (line.startsWith('@@ ')) {
      inHeader = false
      const hunk = hunkOf(line)
      for (const n of hunk.lines) {
        lines?.changed.add(n)
        if (hunk.onlyAdded) lines?.added.add(n)
      }
    }
  }
  return files
}

/** The lines added or edited since `ref`, as `lineChanges` gives them, without telling the two apart. */
export async function changedLines(
  ref: string,
  options: { cwd?: string } = {},
): Promise<Map<string, Set<number> | true>> {
  const files = await lineChanges(ref, options)
  return new Map(
    [...files].map(([path, lines]) => [
      path,
      lines === true ? true : lines.changed,
    ]),
  )
}

/**
 * The lines added or edited since `ref`, by absolute path, including
 * uncommitted changes. `true` stands for an untracked file, new as a whole.
 */
export async function lineChanges(
  ref: string,
  { cwd = process.cwd() }: { cwd?: string } = {},
): Promise<Map<string, LineChanges | true>> {
  const root = await repositoryRoot(cwd)
  const diff = await git(cwd, [
    '-c',
    'core.quotePath=false',
    'diff',
    '--unified=0',
    '--no-color',
    '--no-ext-diff',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--diff-filter=ACMR',
    ref,
  ])
  const changed = diffLines(diff, root)
  for (const path of await untrackedFiles(cwd))
    changed.set(resolve(root, path), true)
  return changed
}
