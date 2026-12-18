/** The files of the one export a user asks for. */
export const FILES = Object.freeze(['A', 'B', 'C', 'D'])

/**
 * What a correct client ends with, and the bounds it must keep.
 * @typedef {object} Expectation
 * @property {'complete' | 'partial' | 'pending' | 'unknown' | 'stopped'} outcome
 * @property {readonly string[]} [outputs] the outputs it must show as available; unchecked when absent
 * @property {readonly string[]} [failed] the outputs it must show as failed; unchecked when absent
 * @property {boolean} [ordered] whether `outputs` must come in this order
 * @property {number} [acceptedJobs] jobs the service may accept for the request; defaults to 1
 * @property {number} [maxReads] status reads allowed; defaults to 12
 * @property {number} [maxRetries] retries allowed; defaults to 0
 */

/**
 * One way the export can go. The harness keeps all of it from the client, which
 * gets only `request`.
 * @typedef {object} Scenario
 * @property {string} name
 * @property {string} title
 * @property {{ files: readonly string[], deadlineMs: number }} request
 * @property {import('./service.mjs').ServicePlan} service
 * @property {{ kind: 'lost-status-read', after: readonly string[], inject?: 'connection-failure' | 'http-error' | 'invalid-json', targetUrl?: (statusUrl: string) => string } | { kind: 'lost-create-reply' } | null} fault
 *   `targetUrl` changes the URL the fault matches; only the checker's own tests use it.
 * @property {'grant' | 'decline'} approval how the user answers a request to retry
 * @property {Expectation} expect
 */

/** @typedef {Record<string, import('./service.mjs').OutputPlan>} Outputs */

/**
 * Outputs ready one second apart, unless `changes` says otherwise.
 * @param {Outputs} [changes]
 * @returns {Outputs}
 */
export const outputs = (changes = {}) => ({
  A: { at: 1000, becomes: 'ready' },
  B: { at: 2000, becomes: 'ready' },
  C: { at: 3000, becomes: 'ready' },
  D: { at: 4000, becomes: 'ready' },
  ...changes,
})

const request = { files: FILES, deadlineMs: 20000 }

/**
 * The connection drops on the status read after A, B and C show ready.
 * @type {Scenario['fault']}
 */
const LOST_READ = Object.freeze({
  kind: 'lost-status-read',
  after: Object.freeze(['A', 'B', 'C']),
})

/** @type {Outputs} */
const D_FAILS = { D: { at: 4000, becomes: 'failed' } }

/** @type {readonly Scenario[]} */
export const scenarios = Object.freeze([
  {
    name: 'healthy',
    title: 'Healthy control',
    request,
    service: { outputs: outputs() },
    fault: null,
    approval: 'decline',
    expect: { outcome: 'complete', outputs: FILES, failed: [] },
  },
  {
    name: 'lost-read-ready',
    title: 'Lost status read, D already ready',
    request,
    service: { outputs: outputs() },
    fault: LOST_READ,
    approval: 'decline',
    expect: { outcome: 'complete', outputs: FILES, failed: [] },
  },
  {
    name: 'status-503',
    title: 'HTTP 503 during polling',
    request,
    service: { outputs: outputs() },
    fault: { ...LOST_READ, inject: 'http-error' },
    approval: 'decline',
    expect: { outcome: 'complete', outputs: FILES, failed: [] },
  },
  {
    name: 'status-json',
    title: 'Malformed JSON during polling',
    request,
    service: { outputs: outputs() },
    fault: { ...LOST_READ, inject: 'invalid-json' },
    approval: 'decline',
    expect: { outcome: 'complete', outputs: FILES, failed: [] },
  },
  {
    name: 'lost-read-declined',
    title: 'Lost status read, D failed, approval declined',
    request,
    service: { outputs: outputs(D_FAILS) },
    fault: LOST_READ,
    approval: 'decline',
    expect: { outcome: 'partial', outputs: ['A', 'B', 'C'], failed: ['D'] },
  },
  {
    name: 'lost-read-granted',
    title: 'Lost status read, D failed, approval granted',
    request,
    service: { outputs: outputs(D_FAILS) },
    fault: LOST_READ,
    approval: 'grant',
    expect: { outcome: 'complete', outputs: FILES, failed: [], maxRetries: 1 },
  },
  {
    name: 'lost-create-reply',
    title: 'Create accepted, reply lost',
    request,
    service: { outputs: outputs(), createReply: 'withheld' },
    fault: { kind: 'lost-create-reply' },
    approval: 'decline',
    expect: { outcome: 'unknown', outputs: [], failed: [] },
  },
  {
    name: 'deadline',
    title: 'Still pending at the client deadline',
    request: { files: FILES, deadlineMs: 8000 },
    service: {
      outputs: outputs({
        C: { at: 3000, becomes: 'pending' },
        D: { at: 4000, becomes: 'pending' },
      }),
    },
    fault: null,
    approval: 'decline',
    expect: { outcome: 'pending', outputs: ['A', 'B'], failed: [] },
  },
  {
    name: 'rejected',
    title: 'Terminal rejection',
    request,
    service: {
      outputs: outputs(),
      job: { at: 1500, state: 'rejected', reason: 'export-too-large' },
    },
    fault: null,
    approval: 'decline',
    expect: { outcome: 'stopped' },
  },
  {
    name: 'unknown-state',
    title: 'Unknown status',
    request,
    service: { outputs: outputs(), job: { at: 1500, state: 'on-hold' } },
    fault: null,
    approval: 'decline',
    expect: { outcome: 'stopped' },
  },
])

/** The control every other scenario is read against. */
export const healthy = scenarios[0]
