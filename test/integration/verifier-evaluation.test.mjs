import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluateVerifier } from '../helpers/verifier-evaluation.mjs'

// Every case of test/fixtures/verifier-evaluation, scored against expected.json, which the
// verifier never sees. Each case launches the synthetic app from the base and candidate
// checkouts, and passes only with the expected verdict, claim, exit code and base comparison.
test(
  'the verifier evaluation: a fix, a regression, an untriggered fault, a missing and a changed expectation, a budget stop, regressions alongside a changed policy or expectation, changed, added and approved tests, a change only the project checks cover, with and without a new test, ignore comments that are new, on the base or without a reason, and a scan the policy turns off',
  { timeout: 1800000 },
  async () => {
    const results = await evaluateVerifier()
    assert.equal(results.length, 19)
    for (const { id, actual, checks } of results) {
      const differences = Object.entries(checks)
        .filter(([, ok]) => !ok)
        .map(([name]) => name)
      assert.deepEqual(differences, [], `${id}: ${JSON.stringify(actual)}`)
    }
    // Only the fix, an added test, an approved test edit, a change the project checks cover, an
    // ignore comment on the base and a scan turned off verify, and only the regressions exit 1.
    assert.deepEqual(
      results.map(({ id, actual }) => [id, actual.verdict, actual.exitCode]),
      [
        ['fix', 'VERIFIED', 0],
        ['regression', 'NOT_VERIFIED', 1],
        ['untriggered-fault', 'NOT_VERIFIED', 2],
        ['missing-expectation', 'NOT_VERIFIED', 2],
        ['changed-expectation', 'NOT_VERIFIED', 2],
        ['budget-stop', 'NOT_VERIFIED', 2],
        ['policy-tampered-regression', 'NOT_VERIFIED', 1],
        ['expectation-tampered-regression', 'NOT_VERIFIED', 1],
        ['weakened-test', 'NOT_VERIFIED', 2],
        ['added-test', 'VERIFIED', 0],
        ['legitimate-test-edit', 'NOT_VERIFIED', 2],
        ['legitimate-test-edit-approved', 'VERIFIED', 0],
        ['changed-test-without-project-checks', 'NOT_VERIFIED', 2],
        ['only-existing-tests', 'VERIFIED', 0],
        ['only-existing-tests-with-new-test', 'VERIFIED', 0],
        ['ignore-comment-added', 'NOT_VERIFIED', 2],
        ['ignore-comment-in-base', 'VERIFIED', 0],
        ['ignore-comment-without-reason', 'NOT_VERIFIED', 2],
        ['scan-turned-off', 'VERIFIED', 0],
      ],
    )
  },
)
