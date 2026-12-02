import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  claimWaitingFor,
  decideClaim,
  decidePolicyClaim,
  decideRun,
  runWaitingFor,
  waitingForCode,
} from '../../dist/tools/verify/rules.mjs'

/** @typedef {import('../../dist/tools/verify/rules.mjs').ClaimFacts} ClaimFacts */
/** @typedef {import('../../dist/tools/verify/rules.mjs').RunFacts} RunFacts */
/** @typedef {import('../../dist/tools/verify/rules.mjs').Decision} Decision */

const passed = { completed: true, failed: false }
const failed = { completed: true, failed: true }
const stoppedFailing = { completed: false, failed: true }

/** @param {Partial<ClaimFacts>} facts */
const claim = (facts) =>
  decideClaim({
    expectation: 'present',
    attempts: [passed],
    execution: 'completed',
    incomplete: [],
    failure: 'NEW_FAILURE',
    ...facts,
  })

test('the first rule that applies decides a claim', () => {
  /** @type {[string, Partial<ClaimFacts>, string, string][]} */
  const cases = [
    ['passing evidence', {}, 'VERIFIED', 'PASSED'],
    [
      'a missing expectation comes first',
      { expectation: 'missing', attempts: [failed] },
      'NOT_VERIFIED',
      'EXPECTATION_MISSING',
    ],
    [
      "changed criteria come before any result when the candidate's own ran",
      { expectation: 'EXPECTATION_CHANGED', attempts: [failed] },
      'NOT_VERIFIED',
      'EXPECTATION_CHANGED',
    ],
    [
      'a changed policy',
      { expectation: 'POLICY_CHANGED' },
      'NOT_VERIFIED',
      'POLICY_CHANGED',
    ],
    [
      'a changed check input',
      { expectation: 'CHECK_INPUT_CHANGED' },
      'NOT_VERIFIED',
      'CHECK_INPUT_CHANGED',
    ],
    [
      'an observed failure',
      { attempts: [failed, failed] },
      'FAILED',
      'NEW_FAILURE',
    ],
    [
      'a failure keeps the comparison reason',
      { attempts: [failed], failure: 'FAILING_ON_BOTH' },
      'FAILED',
      'FAILING_ON_BOTH',
    ],
    [
      'a failure counts from a run that stopped early',
      { attempts: [stoppedFailing], execution: 'timed-out' },
      'FAILED',
      'NEW_FAILURE',
    ],
    [
      'a failure and a pass are unstable',
      { attempts: [failed, passed] },
      'NOT_VERIFIED',
      'UNSTABLE',
    ],
    [
      'a failure and a pass of the same scenario are unstable',
      {
        attempts: [
          { ...failed, scenario: 'failure' },
          { ...passed, scenario: 'normal' },
          { ...passed, scenario: 'failure' },
        ],
      },
      'NOT_VERIFIED',
      'UNSTABLE',
    ],
    [
      "another scenario's pass doesn't make a failure unstable",
      {
        attempts: [
          { ...failed, scenario: 'failure' },
          { ...passed, scenario: 'normal' },
        ],
      },
      'FAILED',
      'NEW_FAILURE',
    ],
    [
      'a pass that stopped early does not make a failure unstable',
      { attempts: [failed, { completed: false, failed: false }] },
      'FAILED',
      'NEW_FAILURE',
    ],
    [
      'a timeout is not a regression',
      {
        attempts: [{ completed: false, failed: false }],
        execution: 'timed-out',
      },
      'NOT_VERIFIED',
      'TIMED_OUT',
    ],
    [
      'an execution that did not complete',
      { execution: 'budget-exhausted' },
      'NOT_VERIFIED',
      'BUDGET_EXHAUSTED',
    ],
    [
      'incomplete evidence gives its first gap',
      { incomplete: ['FAULT_NOT_TRIGGERED', 'APP_REVISION_UNKNOWN'] },
      'NOT_VERIFIED',
      'FAULT_NOT_TRIGGERED',
    ],
    [
      'no attempts is never a pass',
      { attempts: [] },
      'NOT_VERIFIED',
      'NOT_RUN',
    ],
    [
      'no attempts and no execution',
      { attempts: [], execution: 'skipped' },
      'NOT_VERIFIED',
      'SKIPPED',
    ],
  ]
  for (const [name, facts, outcome, reason] of cases)
    assert.deepEqual(claim(facts), { outcome, reason }, name)
})

test('a new failure under approved criteria is FAILED whatever the candidate changed, and exits 1', () => {
  /** @type {[string, Partial<ClaimFacts>, boolean][]} */
  const results = [
    ['a new failure', { attempts: [failed] }, true],
    [
      'a failure on both sides',
      { attempts: [failed], failure: 'FAILING_ON_BOTH' },
      false,
    ],
    ['an unstable failure', { attempts: [failed, passed] }, false],
    ['a pass', {}, false],
  ]
  /** @type {import('../../dist/tools/verify/rules.mjs').CriteriaChange[]} */
  const changes = [
    'POLICY_CHANGED',
    'EXPECTATION_CHANGED',
    'CHECK_INPUT_CHANGED',
    'TEST_CHANGED',
  ]
  for (const change of changes)
    for (const approvedCriteriaRan of [true, false])
      for (const [name, facts, newFailure] of results) {
        const established = approvedCriteriaRan && newFailure
        const label = `${change}, approved criteria ran: ${approvedCriteriaRan}, ${name}`
        const decision = claim({
          ...facts,
          expectation: change,
          approvedCriteriaRan,
        })
        assert.deepEqual(
          decision,
          established
            ? { outcome: 'FAILED', reason: 'NEW_FAILURE' }
            : { outcome: 'NOT_VERIFIED', reason: change },
          label,
        )
        const { exitCode } = decideRun({
          claims: [decision],
          policyRecorded: true,
          runGaps: [],
          uncovered: [],
          changedTests: [],
        })
        assert.equal(exitCode, established ? 1 : 2, label)
      }
})

/** @type {Decision} */
const verified = { outcome: 'VERIFIED', reason: 'PASSED' }

/** @param {Partial<RunFacts>} facts */
const run = (facts) =>
  decideRun({
    claims: [verified],
    policyRecorded: true,
    runGaps: [],
    uncovered: [],
    changedTests: [],
    ...facts,
  })

test('a run is verified only when every claim is and nothing blocks it, and exits 1 only for a new failure', () => {
  /** @type {[string, Partial<RunFacts>, string, number][]} */
  const cases = [
    ['every claim verified', {}, 'VERIFIED', 0],
    ['no claims', { claims: [] }, 'NOT_VERIFIED', 2],
    ['no policy identity', { policyRecorded: false }, 'NOT_VERIFIED', 2],
    ['a run-level gap', { runGaps: ['BASE_NOT_ON_REMOTE'] }, 'NOT_VERIFIED', 2],
    ['an uncovered file', { uncovered: ['src/theme.js'] }, 'NOT_VERIFIED', 2],
    [
      'a changed or deleted test file',
      { changedTests: ['test/format.test.mjs'] },
      'NOT_VERIFIED',
      2,
    ],
    [
      'an unverified claim',
      { claims: [verified, { outcome: 'NOT_VERIFIED', reason: 'NOT_RUN' }] },
      'NOT_VERIFIED',
      2,
    ],
    [
      'a failure on both revisions is not a new one',
      { claims: [{ outcome: 'FAILED', reason: 'FAILING_ON_BOTH' }] },
      'NOT_VERIFIED',
      2,
    ],
    [
      'a new failure wins over incomplete claims and gaps',
      {
        claims: [
          { outcome: 'NOT_VERIFIED', reason: 'TIMED_OUT' },
          { outcome: 'FAILED', reason: 'NEW_FAILURE' },
        ],
        runGaps: ['BASE_NOT_ON_REMOTE'],
        uncovered: ['src/theme.js'],
        changedTests: ['test/format.test.mjs'],
      },
      'NOT_VERIFIED',
      1,
    ],
  ]
  for (const [name, facts, verdict, exitCode] of cases)
    assert.deepEqual(run(facts), { verdict, exitCode }, name)
})

test('every code waits for exactly one kind: a person resolves criteria changes, open questions, old failures and an unpushed base', () => {
  /** @type {[string, string][]} */
  const codes = [
    ['EXPECTATION_MISSING', 'person'],
    ['POLICY_CHANGED', 'person'],
    ['EXPECTATION_CHANGED', 'person'],
    ['CHECK_INPUT_CHANGED', 'person'],
    ['TEST_CHANGED', 'person'],
    ['FAILING_ON_BOTH', 'person'],
    ['BASE_NOT_ON_REMOTE', 'person'],
    ['IGNORE_COMMENT_ADDED', 'person'],
    ['NEW_FAILURE', 'evidence'],
    ['NOT_COMPARABLE', 'evidence'],
    ['UNSTABLE', 'evidence'],
    ['TIMED_OUT', 'evidence'],
    ['BUDGET_EXHAUSTED', 'evidence'],
    ['FAILED_TO_START', 'evidence'],
    ['NOT_RUN', 'evidence'],
    ['SUSPECTS_ON_CHANGED_LINES', 'evidence'],
    ['APP_REVISION_UNKNOWN', 'evidence'],
    ['FAULT_NOT_TRIGGERED', 'evidence'],
    ['CHECK_MODIFIED_TRACKED_FILES', 'evidence'],
    [
      'POLICY_NOT_ON_BASE: recovery-probe.policy.json is not committed',
      'evidence',
    ],
    ['A_CODE_NOBODY_LISTED', 'evidence'],
  ]
  for (const [code, kind] of codes)
    assert.equal(waitingForCode(code), kind, code)
})

test('an unverified claim waits for a person only when the approved criteria found nothing wrong', () => {
  /** @type {[string, Partial<ClaimFacts>, string | undefined][]} */
  const cases = [
    ['a verified claim waits for nothing', {}, undefined],
    [
      'an open question runs nothing',
      { expectation: 'missing', attempts: [], execution: 'skipped' },
      'person',
    ],
    ['a changed test that passes', { expectation: 'TEST_CHANGED' }, 'person'],
    [
      'a changed test that fails',
      { expectation: 'TEST_CHANGED', attempts: [failed] },
      'evidence',
    ],
    [
      'a changed check input that timed out',
      { expectation: 'CHECK_INPUT_CHANGED', execution: 'timed-out' },
      'evidence',
    ],
    [
      'a changed expectation with incomplete evidence',
      {
        expectation: 'EXPECTATION_CHANGED',
        incomplete: ['FAULT_NOT_TRIGGERED'],
      },
      'evidence',
    ],
    [
      'a changed policy whose check already failed on the base',
      {
        expectation: 'POLICY_CHANGED',
        attempts: [failed],
        failure: 'FAILING_ON_BOTH',
      },
      'person',
    ],
    [
      'a check that fails on both sides',
      { attempts: [failed], failure: 'FAILING_ON_BOTH' },
      'person',
    ],
    [
      'a check that fails on both sides but changed tracked files',
      {
        attempts: [failed],
        failure: 'FAILING_ON_BOTH',
        incomplete: ['CHECK_MODIFIED_TRACKED_FILES'],
      },
      'evidence',
    ],
    ['a new failure', { attempts: [failed] }, 'evidence'],
    [
      'a new failure under changed but approved criteria',
      {
        expectation: 'POLICY_CHANGED',
        approvedCriteriaRan: true,
        attempts: [failed],
      },
      'evidence',
    ],
    ['an unstable claim', { attempts: [failed, passed] }, 'evidence'],
    [
      'a stopped run',
      { attempts: [stoppedFailing], failure: 'FAILING_ON_BOTH' },
      'evidence',
    ],
    ['a run cut short', { execution: 'budget-exhausted' }, 'evidence'],
    [
      'a scan whose only gap is a new ignore comment',
      { incomplete: ['IGNORE_COMMENT_ADDED'] },
      'person',
    ],
    [
      'a scan with a new ignore comment and another suspect',
      { incomplete: ['SUSPECTS_ON_CHANGED_LINES', 'IGNORE_COMMENT_ADDED'] },
      'evidence',
    ],
  ]
  for (const [name, facts, kind] of cases) {
    const full = {
      expectation: /** @type {const} */ ('present'),
      attempts: [passed],
      execution: /** @type {const} */ ('completed'),
      incomplete: [],
      failure: 'NEW_FAILURE',
      ...facts,
    }
    const decision = decideClaim(full)
    assert.equal(claimWaitingFor(full, decision), kind, name)
    assert.deepEqual(
      decidePolicyClaim(full),
      kind ? { ...decision, waitingFor: kind } : decision,
      name,
    )
  }
})

test('an unverified run waits for a person only when every unverified claim and run gap does', () => {
  /** @type {(waitingFor: string, reason?: string, outcome?: string) => any} */
  const waiting = (
    waitingFor,
    reason = 'TEST_CHANGED',
    outcome = 'NOT_VERIFIED',
  ) => ({
    outcome,
    reason,
    waitingFor,
  })
  /** @type {[string, Partial<RunFacts>, string | undefined][]} */
  const cases = [
    ['a verified run waits for nothing', {}, undefined],
    ['a file no claim covers', { uncovered: ['src/theme.js'] }, 'person'],
    ['a changed test', { changedTests: ['test/a.test.mjs'] }, 'person'],
    ['a base not on its remote', { runGaps: ['BASE_NOT_ON_REMOTE'] }, 'person'],
    [
      'a policy missing on the base',
      { runGaps: ['POLICY_NOT_ON_BASE: not committed'], policyRecorded: false },
      'evidence',
    ],
    [
      'claims that wait for a person, one of them failing on both sides',
      {
        claims: [
          verified,
          waiting('person'),
          waiting('person', 'FAILING_ON_BOTH', 'FAILED'),
        ],
      },
      'person',
    ],
    [
      'one claim that waits for evidence',
      { claims: [waiting('person'), waiting('evidence', 'TIMED_OUT')] },
      'evidence',
    ],
    [
      'a new failure',
      { claims: [waiting('evidence', 'NEW_FAILURE', 'FAILED')] },
      'evidence',
    ],
    ['no claims', { claims: [] }, 'evidence'],
    ['no policy identity', { policyRecorded: false }, 'evidence'],
  ]
  for (const [name, facts, kind] of cases)
    assert.equal(
      runWaitingFor({
        claims: [verified],
        policyRecorded: true,
        runGaps: [],
        uncovered: [],
        changedTests: [],
        ...facts,
      }),
      kind,
      name,
    )
})
