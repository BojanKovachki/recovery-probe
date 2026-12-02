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

const context = {
  policyRecorded: true,
  runGaps: [],
  uncovered: [],
  changedTests: [],
}

test('a verified run says so, and waits for nothing', () => {
  const outcome = runOutcome(
    [claim('project/unit-tests'), claim('suspects/changed-lines')],
    context,
  )
  assert.equal(outcome.verdict, 'VERIFIED')
  assert.equal(outcome.waitingFor, undefined)
  assert.equal(
    outcome.headline,
    'Verified: every claim passed, and nothing needs a person.',
  )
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
