import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runOutcome } from '../../dist/tools/verify/run-outcome.mjs'

/** @typedef {import('../../dist/tools/verify/types.mjs').Claim} Claim */

/**
 * A claim with only what the outcome reads.
 * @param {string} id
 * @param {Partial<Claim>} [fields]
 * @returns {Claim}
 */
const claim = (id, fields = {}) => ({
  id,
  kind: id.startsWith('project/')
    ? 'project-check'
    : id.startsWith('behavior/')
      ? 'behavior'
      : 'suspect-scan',
  statement: '',
  expectation: { source: 'policy', approved: true },
  outcome: 'VERIFIED',
  reason: 'PASSED',
  execution: { status: 'completed', attempts: [] },
  baseline: { status: 'completed' },
  evidence: [],
  gaps: [],
  ...fields,
})

/** @param {Partial<Claim>} fields */
const waiting = (fields) =>
  /** @type {Partial<Claim>} */ ({
    outcome: 'NOT_VERIFIED',
    waitingFor: 'person',
    ...fields,
  })

/** @type {Parameters<typeof runOutcome>[1]} */
const context = {
  policyRecorded: true,
  runGaps: [],
  uncovered: [],
  changedTests: [],
  files: [],
  signals: [],
}

/** @type {(path: string, ...claims: string[]) => import('../../dist/tools/verify/types.mjs').FileCoverage} */
const checked = (path, ...claims) => ({
  path,
  checkedBy: claims.some((c) => c.startsWith('behavior/'))
    ? 'behavior'
    : 'project-checks',
  claims,
})

const existingOnly = (/** @type {string[]} */ ...paths) =>
  /** @type {const} */ ({ code: 'ONLY_EXISTING_TESTS', paths })

test('a verified run waits for nothing, and its headline says what it rests on', () => {
  /** @type {[Partial<typeof context>, string][]} */
  const cases = [
    [{}, 'Verified: nothing changed since the base.'],
    [
      { files: [{ path: 'docs/a.md', checkedBy: 'ignore' }] },
      'Verified: the policy ignores every changed file.',
    ],
    [
      {
        files: [
          checked('src/items.js', 'behavior/items', 'project/unit-tests'),
          checked('src/rows.js', 'behavior/rows'),
        ],
      },
      'Verified by claims `behavior/items`, `behavior/rows`.',
    ],
    [
      {
        files: [
          checked('src/hooks.js', 'project/unit-tests'),
          checked('src/items.js', 'behavior/items'),
        ],
        signals: [existingOnly('src/hooks.js')],
      },
      "Verified by claim `behavior/items`, and `src/hooks.js` by the project's existing tests only.",
    ],
    [
      {
        files: [checked('src/hooks.js', 'project/unit-tests')],
        signals: [existingOnly('src/hooks.js')],
      },
      "Verified by the project's existing tests only: nothing new checks `src/hooks.js`.",
    ],
    [
      {
        files: [checked('src/hooks.js', 'project/unit-tests')],
        signals: [{ code: 'TEST_FILE_ADDED', paths: ['test/hooks.test.mjs'] }],
      },
      'Verified by the project checks, with the tests the change adds.',
    ],
    [
      { files: [checked('package-lock.json', 'project/unit-tests')] },
      'Verified by the project checks.',
    ],
  ]
  for (const [fields, headline] of cases) {
    const outcome = runOutcome(
      [claim('project/unit-tests'), claim('suspects/changed-lines')],
      { ...context, ...fields },
    )
    assert.equal(outcome.verdict, 'VERIFIED', headline)
    assert.equal(outcome.waitingFor, undefined, headline)
    assert.equal(outcome.headline, headline)
  }
})

test('a run that waits for a person names each decision once, and says everything else passed', () => {
  const outcome = runOutcome(
    [
      claim('project/unit-tests', waiting({ reason: 'TEST_CHANGED' })),
      claim(
        'project/lint',
        waiting({
          reason: 'CHECK_INPUT_CHANGED',
          expectation: {
            source: 'policy',
            approved: false,
            // A check's changed inputs list the changed tests too; they're named once.
            changedInputs: ['eslint.config.js', 'test/a.test.mjs'],
          },
        }),
      ),
      claim(
        'project/types',
        waiting({ outcome: 'FAILED', reason: 'FAILING_ON_BOTH' }),
      ),
      claim(
        'behavior/items',
        waiting({
          reason: 'EXPECTATION_MISSING',
          gaps: [
            'EXPECTATION_MISSING: items-ok has an open question instead of a check: Keep the items?',
          ],
        }),
      ),
      claim('suspects/changed-lines'),
    ],
    {
      ...context,
      runGaps: ['BASE_NOT_ON_REMOTE'],
      uncovered: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'src/e.js'],
      changedTests: ['test/a.test.mjs'],
    },
  )
  assert.equal(outcome.waitingFor, 'person')
  assert.equal(outcome.exitCode, 2)
  assert.equal(
    outcome.headline,
    'Not done yet: waiting for a person to approve the edited test `test/a.test.mjs`; ' +
      'approve the changed check input `eslint.config.js`; ' +
      'settle the missing expectation of `behavior/items`: items-ok has an open question instead of a check: Keep the items?; ' +
      'accept that `project/types` already failed before the change; ' +
      "confirm the base, which isn't on its remote branch; " +
      'decide on the changed files no claim covers: `src/a.js`, `src/b.js`, `src/c.js` and 2 more. ' +
      'Everything else passed.',
  )
})

test('a new ignore comment is approved by merging it, and a scan the policy turns off is named in a verified headline', () => {
  const waitingScan = runOutcome(
    [
      claim(
        'suspects/changed-lines',
        waiting({ reason: 'IGNORE_COMMENT_ADDED' }),
      ),
    ],
    {
      ...context,
      signals: [
        {
          code: 'IGNORE_COMMENT_ADDED',
          paths: ['src/a.js:3', 'src/b.js:9'],
          comments: [],
        },
      ],
    },
  )
  assert.equal(
    waitingScan.headline,
    'Not done yet: waiting for a person to approve the ignore comments at `src/a.js:3`, `src/b.js:9` by merging them into the base. Everything else passed.',
  )
  const off = runOutcome([claim('project/unit-tests')], {
    ...context,
    files: [checked('src/items.js', 'behavior/items')],
    scanOff: true,
  })
  assert.equal(
    off.headline,
    'Verified by claim `behavior/items`. The approved policy turns the suspect scan off.',
  )
})

test('a changed policy or expectation needs approving once, by name', () => {
  const outcome = runOutcome(
    [
      claim('project/unit-tests', waiting({ reason: 'POLICY_CHANGED' })),
      claim('behavior/items', waiting({ reason: 'POLICY_CHANGED' })),
      claim('behavior/rows', waiting({ reason: 'EXPECTATION_CHANGED' })),
    ],
    context,
  )
  assert.equal(
    outcome.headline,
    'Not done yet: waiting for a person to approve the change to the policy; approve the changed expectation of `behavior/rows`. Everything else passed.',
  )
})

test('a run not shown to work leads with a new failure, then run gaps, then the rest, and counts the others', () => {
  const outcome = runOutcome(
    [
      claim(
        'project/unit-tests',
        waiting({
          reason: 'BUDGET_EXHAUSTED',
          waitingFor: 'evidence',
          execution: { status: 'budget-exhausted', attempts: [] },
          gaps: ['BUDGET_EXHAUSTED: the rest of the attempts would not fit'],
        }),
      ),
      claim(
        'project/types',
        waiting({
          outcome: 'FAILED',
          reason: 'NEW_FAILURE',
          waitingFor: 'evidence',
        }),
      ),
      claim('project/lint', waiting({ reason: 'TEST_CHANGED' })),
    ],
    { ...context, runGaps: ['POLICY_INVALID: claims[0].id is required'] },
  )
  assert.equal(outcome.waitingFor, 'evidence')
  assert.equal(outcome.exitCode, 1)
  assert.equal(
    outcome.headline,
    'Not shown to work: `project/types` fails after the change and passed before it (and 2 more problems).',
  )
})

test('a problem names what kept the claim from verifying: its status, its changed criteria failing, or its gap', () => {
  /** @type {[Partial<Claim>, string][]} */
  const cases = [
    [
      {
        reason: 'TIMED_OUT',
        execution: { status: 'timed-out', attempts: [] },
      },
      "`project/x` didn't finish within its time limit",
    ],
    [
      {
        reason: 'TEST_CHANGED',
        baseline: { status: 'completed', comparison: 'NEW_FAILURE' },
      },
      '`project/x` fails after the change',
    ],
    [
      {
        reason: 'FAILED_TO_START',
        execution: { status: 'failed-to-start', attempts: [] },
        gaps: [
          'FAILED_TO_START: The suspect scanner reads code with TypeScript',
        ],
      },
      "`project/x` couldn't start: The suspect scanner reads code with TypeScript",
    ],
    [
      {
        reason: 'SUSPECTS_ON_CHANGED_LINES',
        gaps: ['SUSPECTS_ON_CHANGED_LINES: 2 to prove or dismiss'],
      },
      '`project/x` found suspects on changed lines: 2 to prove or dismiss',
    ],
    [
      {
        reason: 'APP_REVISION_UNKNOWN',
        gaps: ['APP_REVISION_UNKNOWN: the app was started by hand'],
      },
      "`project/x` isn't verified: the app was started by hand",
    ],
    [
      {
        reason: 'REQUEST_FAULT_NOT_TRIGGERED',
        gaps: ['REQUEST_FAULT_NOT_TRIGGERED'],
      },
      "`project/x` isn't verified: REQUEST_FAULT_NOT_TRIGGERED",
    ],
  ]
  for (const [fields, problem] of cases) {
    const { headline } = runOutcome(
      [claim('project/x', waiting({ waitingFor: 'evidence', ...fields }))],
      context,
    )
    assert.equal(headline, `Not shown to work: ${problem}.`)
  }
})

test('the reasons keep their wording: one per unverified claim, run gap, uncovered files and changed tests', () => {
  const { reasons } = runOutcome(
    [
      claim(
        'project/unit-tests',
        waiting({ reason: 'NEW_FAILURE', criteriaChange: 'TEST_CHANGED' }),
      ),
      claim('suspects/changed-lines'),
    ],
    {
      ...context,
      runGaps: ['BASE_NOT_ON_REMOTE'],
      uncovered: ['src/a.js'],
      changedTests: ['test/a.test.mjs'],
    },
  )
  assert.deepEqual(reasons, [
    'project/unit-tests: NEW_FAILURE, and TEST_CHANGED needs approval on the base',
    'BASE_NOT_ON_REMOTE',
    '1 changed file(s) no claim covers: src/a.js',
    '1 test file(s) changed or deleted, which a person must approve on the base: test/a.test.mjs',
  ])
})
