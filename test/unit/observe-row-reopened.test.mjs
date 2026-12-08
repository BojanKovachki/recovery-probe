import { test } from 'node:test'
import assert from 'node:assert/strict'
import { observationConfig } from '../../dist/workflows/observe/config.mjs'
import { RowTracker } from '../../dist/workflows/observe/rows.mjs'
import { fake } from '../helpers/fake.mjs'

/** @typedef {import('../../dist/workflows/observe/reopened.mjs').RowReopenedFinding} RowReopenedFinding */

const STATES = ['Failed', 'Downloading', 'Installed']

test('rows.done names tracked states', () => {
  const base = {
    transport: 'http',
    endpoint: 'http://localhost/api',
    regionSelector: '#r',
    contentSelector: 'li',
  }
  const rows = { selector: 'li', state: '.state', states: STATES }
  const config = observationConfig({
    ...base,
    rows: { ...rows, done: ['Installed'] },
  })
  assert.deepEqual(config.rows.done, ['Installed'])
  assert.deepEqual(observationConfig(config).rows, config.rows)
  for (const done of [['Queued'], [], ['Installed', 'Installed']])
    assert.throws(
      () => observationConfig({ ...base, rows: { ...rows, done } }),
      /rows\.done must list unique labels/,
    )
})

/** One sample per state; null leaves the row out, as when it left the region. */
const track = (states, actions = []) => {
  const tracker = new RowTracker(
    fake({
      rows: { states: STATES, done: ['Installed'] },
      lagThresholdMs: 1000,
      minUnchangedReads: 2,
    }),
  )
  tracker.addActions(actions)
  states.forEach((state, i) =>
    tracker.add(
      fake({
        index: i + 1,
        interval: 1,
        fromMs: (i + 1) * 100,
        toMs: (i + 1) * 100 + 50,
        rows: { items: state === null ? [] : [{ row: 'retried', state }] },
        completed: 0,
        data: null,
      }),
    ),
  )
  return /** @type {RowReopenedFinding[]} */ (tracker.snapshot().findings)
}

test('a row shown unfinished after it was done is reported once, until it is done again', () => {
  const findings = track(
    ['Failed', 'Installed', 'Installed', 'Downloading', 'Failed', 'Installed'],
    [fake({ name: 'retry', atMs: 180 })],
  )
  assert.equal(findings.length, 1)
  const [finding] = findings
  assert.equal(finding.code, 'ROW_REOPENED')
  assert.equal(finding.kind, 'observation')
  assert.equal(finding.row, 'retried')
  assert.equal(finding.doneState, 'Installed')
  assert.equal(finding.state, 'Downloading')
  assert.deepEqual(finding.firstSeenMs, [400, 450])
  assert.equal(finding.lastSeenMs, 550)
  assert.equal(finding.samples, 2)
  assert.equal(finding.doneAgainByMs, 650)
  assert.deepEqual(finding.afterAction, {
    name: 'retry',
    atMs: 180,
    seenAfterActionMs: [220, 270],
  })
  assert.equal(
    finding.summary,
    'Row ‘retried’ showed Installed, then Downloading, in 2 samples from 0.4–0.5 s to 0.6 s; Installed again by 0.7 s; first seen 0.2–0.3 s after action ‘retry’.',
  )
})

test('a row still unfinished when last seen says so', () => {
  const [finding] = track(['Installed', 'Downloading'])
  assert.equal(finding.doneAgainByMs, null)
  assert.match(finding.summary, /; still not Installed when last seen\.$/)
})

test('a download that finishes, a row drawn without its state for a moment, and a row that comes back are not reported', () => {
  assert.deepEqual(track(['Downloading', 'Downloading', 'Installed']), [])
  // 'none' and 'other' are no tracked state, so they open nothing.
  assert.deepEqual(track(['Installed', 'none', 'other', 'Installed']), [])
  // A row that left the region and came back starts over, as a new item would.
  assert.deepEqual(track(['Installed', null, 'Downloading']), [])
})

test('nothing is tracked without rows.done', () => {
  const tracker = new RowTracker(
    fake({
      rows: { states: STATES },
      lagThresholdMs: 1000,
      minUnchangedReads: 2,
    }),
  )
  ;['Installed', 'Downloading'].forEach((state, i) =>
    tracker.add(
      fake({
        index: i + 1,
        interval: 1,
        fromMs: i * 100,
        toMs: i * 100 + 50,
        rows: { items: [{ row: 'retried', state }] },
        completed: 0,
        data: null,
      }),
    ),
  )
  assert.deepEqual(
    tracker.snapshot().findings.filter((f) => f.code === 'ROW_REOPENED'),
    [],
  )
})
