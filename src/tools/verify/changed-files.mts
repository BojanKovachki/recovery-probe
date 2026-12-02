import type { ChangedFile } from '../plan/changes.mjs'
import { safeRelativePath } from '../plan/paths.mjs'
import { globRegExp, selections } from '../plan/select.mjs'
import { isScannable } from '../suspects/files.mjs'
import { matchingVersion, type Registries, type Sides } from './criteria.mjs'
import type { Policy } from './policy.mjs'
import type { FileCoverage, ReviewSignal } from './types.mjs'

/** What the candidate did to the files the base's policy names as tests. */
export interface TestChanges {
  /** Test files the candidate changed or deleted: criteria a person must approve. */
  changed: string[]
  /** Every deleted, changed and added test file, by code; added ones are only for review. */
  signals: ReviewSignal[]
  /** Each side's test files, hashed by path and committed content; null when it has none. */
  versions: Record<'base' | 'candidate', string | null>
}

const CODES: Record<ChangedFile['status'], ReviewSignal['code']> = {
  deleted: 'TEST_FILE_DELETED',
  modified: 'TEST_FILE_CHANGED',
  added: 'TEST_FILE_ADDED',
  untracked: 'TEST_FILE_ADDED',
  // A renamed test is deleted at its old path; its new path counts as added.
  renamed: 'TEST_FILE_ADDED',
}
const ORDER: ReviewSignal['code'][] = [
  'TEST_FILE_DELETED',
  'TEST_FILE_CHANGED',
  'TEST_FILE_ADDED',
]

/** The changed files that match the base's `testFiles` patterns, and each side's test files' hash. */
export async function testChanges(
  sides: Sides,
  changes: ChangedFile[],
  patterns: string[],
): Promise<TestChanges> {
  const rules = patterns.map(globRegExp)
  const isTest = (path: string) => rules.some((rule) => rule.test(path))
  const found = new Map<ReviewSignal['code'], string[]>()
  const add = (code: ReviewSignal['code'], path: string) =>
    found.set(code, [...(found.get(code) ?? []), path])
  for (const change of changes) {
    if (change.previousPath && isTest(change.previousPath))
      add('TEST_FILE_DELETED', change.previousPath)
    if (isTest(change.path)) add(CODES[change.status], change.path)
  }
  const signals = ORDER.filter((code) => found.has(code)).map((code) => ({
    code,
    paths: found.get(code)!.sort(),
  }))
  return {
    changed: signals
      .filter((signal) => signal.code !== 'TEST_FILE_ADDED')
      .flatMap((signal) => signal.paths)
      .sort(),
    signals,
    versions: {
      base: await matchingVersion(sides.root, sides.base, rules),
      candidate: await matchingVersion(sides.root, sides.candidate, rules),
    },
  }
}

/**
 * What each project check covers: its `covers` patterns, and the inputs that name whole files or
 * patterns, whose changes its claim already reports. `file#a.b` names one value, not the file.
 */
const projectCoverage = (policy: Policy) =>
  policy.projectChecks.map((check) => ({
    name: `project/${check.id}`,
    paths: [
      ...check.covers,
      ...check.inputs.filter((input) => !input.includes('#')),
    ],
  }))

/** What each behavior claim covers: its scenarios' paths in the base registry. */
const behaviorCoverage = (policy: Policy, registries: Registries) =>
  policy.claims.flatMap((claim) =>
    [claim.failurePath, claim.normalPath].map((name) => {
      const paths = registries.base.get(name)?.paths
      return {
        name: `behavior/${claim.id}`,
        paths: (Array.isArray(paths) ? paths : []).filter(
          (path): path is string =>
            typeof path === 'string' && Boolean(safeRelativePath(path)),
        ),
      }
    }),
  )

/** What checked a changed file, from the claims that cover it. */
const fileCoverage = (path: string, claims: string[]): FileCoverage => ({
  path,
  checkedBy: !claims.length
    ? 'uncovered'
    : claims.some((claim) => claim.startsWith('behavior/'))
      ? 'behavior'
      : 'project-checks',
  ...(claims.length ? { claims: claims.sort() } : {}),
})

/**
 * Changed files the base's ignore rules leave out, those no claim covers, and what checked each
 * one: a behavior claim by its scenarios' paths, a project check as `projectCoverage` says.
 */
export function coverageOf(
  policy: Policy,
  registries: Registries,
  changes: ChangedFile[],
) {
  const rules = policy.ignore.map(globRegExp)
  const ignored = changes.filter((change) =>
    rules.some((rule) => rule.test(change.path)),
  )
  const rest = changes.filter((change) => !ignored.includes(change))
  const entries = [
    ...behaviorCoverage(policy, registries),
    ...projectCoverage(policy),
  ]
  const found = selections(rest, entries)
  const files = rest.map((change) =>
    fileCoverage(
      change.path,
      found.filter((s) => s.file === change.path).map((s) => s.entry),
    ),
  )
  return {
    uncovered: files
      .filter((file) => file.checkedBy === 'uncovered')
      .map((file) => file.path),
    ignored: ignored.map((change) => change.path),
    files: [
      ...files,
      ...ignored.map((change) => ({
        path: change.path,
        checkedBy: 'ignore' as const,
      })),
    ].sort((a, b) => (a.path < b.path ? -1 : 1)),
  }
}

const ONLY_EXISTING_NOTE =
  "Only the project's existing tests checked these files. If your change adds or changes behavior, add a test for it. Added tests never block."

/**
 * The changed product files that only project checks cover, when the change adds or edits no
 * test: nothing new checks what they do. A product file is a source file that is neither a test
 * nor a check's input, which is a criterion its claim already reports.
 */
export function onlyExistingTests(
  files: FileCoverage[],
  changes: ChangedFile[],
  tests: Pick<TestChanges, 'signals'>,
  policy: Pick<Policy, 'testFiles' | 'projectChecks'>,
): ReviewSignal[] {
  if (tests.signals.some((signal) => signal.code !== 'TEST_FILE_DELETED'))
    return []
  const criteria = [
    ...policy.testFiles,
    ...policy.projectChecks.flatMap(({ inputs }) =>
      inputs.filter((input) => !input.includes('#')),
    ),
  ].map(globRegExp)
  const deleted = new Set(
    changes.filter((c) => c.status === 'deleted').map((c) => c.path),
  )
  const paths = files
    .filter(
      ({ path, checkedBy }) =>
        checkedBy === 'project-checks' &&
        !deleted.has(path) &&
        isScannable(path, false) &&
        !criteria.some((rule) => rule.test(path)),
    )
    .map((file) => file.path)
  return paths.length
    ? [{ code: 'ONLY_EXISTING_TESTS', paths, note: ONLY_EXISTING_NOTE }]
    : []
}
