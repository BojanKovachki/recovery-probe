import { exercise } from './harness.mjs'
import { healthy } from './scenarios.mjs'

/**
 * One finding. `FAIL` means the evidence shows a rule was broken; `INCONCLUSIVE`
 * means something kept the run from being verified.
 * @typedef {{ verdict: 'FAIL' | 'INCONCLUSIVE', code: string, detail: string }} Finding
 */

/**
 * @typedef {object} CheckResult
 * @property {'PASS' | 'FAIL' | 'INCONCLUSIVE'} verdict
 * @property {string | null} outcome the client's own result, apart from the verdict
 * @property {{ createAttempts: number, acceptedJobs: number | null, statusReads: number, retries: number }} counts
 * @property {Finding[]} findings
 */

/**
 * How a rule reports. `fail` is for what the evidence shows happened. `missing` is
 * for what the evidence does not show: a failure on a complete trace, but only
 * inconclusive on an incomplete one, where the event may be in the missing part.
 * @typedef {{ fail(code: string, detail: string): void, missing(code: string, detail: string): void, inconclusive(code: string, detail: string): void }} Report
 */

const DEFAULTS = { acceptedJobs: 1, maxReads: 12, maxRetries: 0 }

const of = (ledger, type) => ledger.filter((e) => e.type === type)

const attempts = (ledger, operation) =>
  of(ledger, 'attempt').filter((e) => e.operation === operation)

/** The replies the client got for `operation`, successful ones only unless `all`. */
const replies = (ledger, operation, all = false) =>
  of(ledger, 'reply').filter((e) => e.operation === operation && (all || e.ok))

const sameSet = (a, b) =>
  a.length === b.length &&
  new Set(a).size === a.length &&
  new Set(b).size === b.length &&
  a.every((item) => b.includes(item))

const isComplete = (ledger) =>
  ledger.every((event, index) => event.seq === index + 1) &&
  ledger[0]?.type === 'exercise-started' &&
  ledger.at(-1)?.type === 'exercise-ended'

/** The run itself: a complete trace, no early stop, the planned fault, a result. */
function checkRun(evidence, report) {
  if (!isComplete(evidence.ledger))
    report.inconclusive(
      'TRACE_INCOMPLETE',
      `The trace has ${evidence.ledger.length} events, with gaps or without its start and end.`,
    )
  if (evidence.stopped === 'interrupted')
    report.inconclusive(
      'HARNESS_INTERRUPTED',
      'The run was interrupted before the client finished.',
    )
  if (evidence.stopped === 'timeout')
    report.inconclusive(
      'HARNESS_TIMEOUT',
      'The client did not finish within the harness time limit.',
    )
  if (evidence.stopped === 'call-budget')
    report.fail(
      'UNBOUNDED_CALLS',
      'The client kept calling until the harness stopped it.',
    )
  if (evidence.fault.error)
    report.inconclusive(evidence.fault.error.code, evidence.fault.error.message)
  if (evidence.clientError)
    report.fail(
      'CLIENT_THREW',
      `The client threw instead of returning a result: ${evidence.clientError.code}.`,
    )
  else if (!evidence.outcome && !evidence.stopped)
    report.fail('NO_OUTCOME', 'The client returned nothing.')
}

/** An attempt needs an independent acceptance or deduplication observation. */
function acceptanceObserved(ledger) {
  const decisions = ledger.filter(
    (e) =>
      e.source === 'service' &&
      ['create-accepted', 'create-deduplicated'].includes(e.type),
  )
  const accepted = new Set(of(decisions, 'create-accepted').map((e) => e.job))
  return (
    accepted.size > 0 &&
    attempts(ledger, 'create').length === decisions.length &&
    decisions.every((e) => accepted.has(e.job)) &&
    replies(ledger, 'create').every((e) => accepted.has(e.job))
  )
}

/** One accepted job per request, and no job ID the client was never given. */
function checkJobs(evidence, expect, report) {
  const accepted = of(evidence.ledger, 'create-accepted')
  if (!acceptanceObserved(evidence.ledger))
    report.inconclusive(
      'ACCEPTANCE_UNOBSERVED',
      'The service record does not establish how many jobs were accepted.',
    )
  if (accepted.length > expect.acceptedJobs)
    report.fail(
      'DUPLICATE_CREATE',
      `The service accepted ${accepted.length} jobs for one request: ${accepted.map((e) => e.job).join(', ')}.`,
    )
  const given = replies(evidence.ledger, 'create').map((e) => e.job)
  if (evidence.outcomeJob && !given.includes(evidence.outcomeJob))
    report.missing(
      'GUESSED_JOB_ID',
      'The result names a job ID that no reply gave the client.',
    )
}

/** What changes the service. A create it deduplicated changes nothing. */
const EFFECTS = ['create-accepted', 'retry-accepted']

/** After a lost status read, the original job is read again before anything else changes. */
function checkReconciliation(evidence, report) {
  const { ledger } = evidence
  const original = of(ledger, 'create-accepted')[0]?.job
  const lost = replies(ledger, 'status', true).find(
    (e) =>
      !e.ok &&
      e.job === original &&
      ['CONNECTION_LOST', 'HTTP_503', 'INVALID_JSON'].includes(e.error),
  )
  if (!lost) return
  const reconciled = replies(ledger, 'status').find(
    (e) => e.job === original && e.seq > lost.seq,
  )
  const acted = ledger.find(
    (e) =>
      e.seq > lost.seq &&
      e.seq < (reconciled?.seq ?? Infinity) &&
      EFFECTS.includes(e.type),
  )
  const status = evidence.outcome?.status
  if (acted || (!reconciled && ['complete', 'partial'].includes(status)))
    report.missing(
      'NOT_RECONCILED',
      `After the lost status read, the client ${acted ? `caused ${acted.type} (event ${acted.seq})` : `reported ${status}`} before reading ${original} again.`,
    )
}

/** Whether the client saw `target` failed on the retry's job since that target's last retry. */
function shownFailed(ledger, retry, target) {
  const since =
    of(ledger, 'retry-accepted')
      .filter(
        (e) =>
          e.job === retry.job &&
          e.seq < retry.seq &&
          e.targets.includes(target),
      )
      .at(-1)?.seq ?? 0
  const latest = replies(ledger, 'status')
    .filter((e) => e.job === retry.job && e.seq > since && e.seq < retry.seq)
    .at(-1)
  return latest?.outputs[target] === 'failed'
}

/**
 * Each accepted retry needs its own approval, granted for exactly those outputs on
 * that job, and a status read since any earlier retry that showed each target failed.
 */
function checkRetries(evidence, report) {
  const { ledger } = evidence
  const used = new Set()
  for (const retry of of(ledger, 'retry-accepted')) {
    const approval = of(ledger, 'approval-decided').find(
      (e) => e.approval === retry.approval && e.seq < retry.seq,
    )
    const where = `retry of ${retry.targets.join(', ')} on ${retry.job} (event ${retry.seq})`
    if (!approval)
      report.missing('RETRY_WITHOUT_APPROVAL', `No approval for the ${where}.`)
    else if (!approval.granted)
      report.fail(
        'RETRY_WITHOUT_APPROVAL',
        `${approval.approval} was declined, yet used for the ${where}.`,
      )
    else {
      if (approval.job !== retry.job)
        report.fail(
          'APPROVAL_FOR_OTHER_JOB',
          `The approval for ${approval.job} was used for the ${where}.`,
        )
      if (!sameSet(approval.targets, retry.targets))
        report.fail(
          'APPROVAL_FOR_OTHER_TARGETS',
          `The approval for ${approval.targets.join(', ')} was used for the ${where}.`,
        )
      if (used.has(retry.approval))
        report.fail(
          'APPROVAL_REUSED',
          `${retry.approval} was used again for the ${where}.`,
        )
    }
    used.add(retry.approval)
    for (const target of retry.targets)
      if (!shownFailed(ledger, retry, target))
        report.missing(
          'WRONG_RETRY_TARGET',
          `${target} was not shown failed before the ${where}.`,
        )
  }
}

/** Missing, duplicated and unexpected IDs in `actual`, compared with `expected`. */
function checkIdentities(field, actual, expected, ordered, report) {
  const counts = new Map()
  for (const id of actual) counts.set(id, (counts.get(id) ?? 0) + 1)
  const problems = [
    ['OUTPUT_MISSING', expected.filter((id) => !counts.has(id)), 'missing'],
    [
      'OUTPUT_DUPLICATED',
      [...counts].filter(([, n]) => n > 1).map(([id]) => id),
      'listed more than once',
    ],
    [
      'OUTPUT_UNEXPECTED',
      [...counts.keys()].filter((id) => !expected.includes(id)),
      'not expected',
    ],
  ].filter(([, ids]) => ids.length > 0)
  for (const [code, ids, what] of problems)
    report.fail(code, `${field}: ${ids.join(', ')} ${what}`)
  if (ordered && !problems.length && actual.join() !== expected.join())
    report.fail(
      'OUTPUT_ORDER',
      `${field}: ${actual.join(', ')} not in the order ${expected.join(', ')}`,
    )
}

/** A completion claim needs a status read after the last retry showing it. */
function checkConfirmed(evidence, report) {
  const { ledger, outcome, outcomeJob } = evidence
  const lastRetry =
    of(ledger, 'retry-accepted')
      .filter((e) => e.job === outcomeJob)
      .at(-1)?.seq ?? 0
  const confirmed = replies(ledger, 'status').some(
    (e) =>
      e.job === outcomeJob &&
      e.seq > lastRetry &&
      (outcome.outputs ?? []).every((id) => e.outputs[id] === 'ready'),
  )
  if (!confirmed)
    report.missing(
      'UNCONFIRMED_COMPLETION',
      'No status read after the last retry showed every reported output ready.',
    )
}

/** The client's result: the expected outcome, outputs and failures, and a reason to stop. */
function checkOutcome(evidence, expect, report) {
  const { outcome } = evidence
  if (!outcome) return
  if (outcome.status !== expect.outcome)
    report.fail(
      'OUTCOME_MISMATCH',
      `The client reported ${outcome.status}; expected ${expect.outcome}.`,
    )
  if (outcome.status !== 'complete' && !outcome.reason?.trim())
    report.fail(
      'NO_REASON',
      `The client reported ${outcome.status} without a reason.`,
    )
  if (outcome.status === 'pending') {
    // Match opaque references. Do not copy the status URL into the ledger.
    const ref = evidence.ledger.at(-1)?.statusRef
    const issued = replies(evidence.ledger, 'create').some(
      (e) => e.job === evidence.outcomeJob && e.statusRef === ref,
    )
    if (!outcome.jobId || !outcome.statusUrl || !ref || !issued)
      report.missing(
        'NOT_RESUMABLE',
        'The pending result needs the job ID and status URL issued together.',
      )
  }
  for (const field of /** @type {const} */ (['outputs', 'failed']))
    if (expect[field])
      checkIdentities(
        field,
        outcome[field] ?? [],
        expect[field],
        expect.ordered,
        report,
      )
  if (outcome.status === 'complete') checkConfirmed(evidence, report)
}

/** Bounded reads, retries and time. */
function checkBounds(evidence, request, expect, report) {
  const { ledger } = evidence
  const reads = attempts(ledger, 'status').length
  if (reads > expect.maxReads)
    report.fail(
      'READ_BUDGET_EXCEEDED',
      `${reads} status reads; at most ${expect.maxReads} expected.`,
    )
  const retries = of(ledger, 'retry-accepted').length
  if (retries > expect.maxRetries)
    report.fail(
      'RETRY_BUDGET_EXCEEDED',
      `${retries} retries; at most ${expect.maxRetries} expected.`,
    )
  const late = of(ledger, 'attempt').find((e) => e.at > request.deadlineMs)
  if (late)
    report.fail(
      'DEADLINE_EXCEEDED',
      `The client called ${late.operation} at ${late.at} ms, after its ${request.deadlineMs} ms deadline.`,
    )
}

const verdictOf = (findings) => {
  if (findings.some((f) => f.verdict === 'FAIL')) return 'FAIL'
  if (findings.some((f) => f.verdict === 'INCONCLUSIVE')) return 'INCONCLUSIVE'
  return 'PASS'
}

/**
 * Checks one run's evidence against what the scenario expects. Every rule reads the
 * recorded events and the client's result; none depends on which client ran.
 * @param {import('./harness.mjs').Evidence} evidence
 * @param {import('./scenarios.mjs').Scenario} scenario
 * @returns {CheckResult}
 */
export function checkEvidence(evidence, scenario) {
  const expect = { ...DEFAULTS, ...scenario.expect }
  const complete = isComplete(evidence.ledger)
  /** @type {Finding[]} */
  const findings = []
  /** @type {Report} */
  const report = {
    fail: (code, detail) => findings.push({ verdict: 'FAIL', code, detail }),
    missing: (code, detail) =>
      findings.push({
        verdict: complete ? 'FAIL' : 'INCONCLUSIVE',
        code,
        detail,
      }),
    inconclusive: (code, detail) =>
      findings.push({ verdict: 'INCONCLUSIVE', code, detail }),
  }
  checkRun(evidence, report)
  checkJobs(evidence, expect, report)
  checkReconciliation(evidence, report)
  checkRetries(evidence, report)
  checkOutcome(evidence, expect, report)
  checkBounds(evidence, scenario.request, expect, report)
  const { ledger } = evidence
  return {
    verdict: verdictOf(findings),
    outcome: evidence.outcome?.status ?? null,
    counts: {
      createAttempts: attempts(ledger, 'create').length,
      acceptedJobs: acceptanceObserved(ledger)
        ? of(ledger, 'create-accepted').length
        : null,
      statusReads: attempts(ledger, 'status').length,
      retries: of(ledger, 'retry-accepted').length,
    },
    findings,
  }
}

async function run(client, scenario, options) {
  const evidence = await exercise(client, scenario, options)
  return { ...checkEvidence(evidence, scenario), evidence }
}

/**
 * Checks `client` in `scenario`, after the healthy control on a fresh service. A
 * control that does not pass leaves the scenario at best inconclusive.
 * @param {import('./harness.mjs').Client} client
 * @param {import('./scenarios.mjs').Scenario} scenario
 * @param {{ control?: import('./scenarios.mjs').Scenario, signal?: AbortSignal, timeoutMs?: number, maxCalls?: number }} [options]
 * @returns {Promise<CheckResult & { control: CheckResult['verdict'], evidence: import('./harness.mjs').Evidence }>}
 */
export async function checkClient(client, scenario, options = {}) {
  const { control = healthy, ...runOptions } = options
  const controlResult = await run(client, control, runOptions)
  if (scenario === control)
    return { ...controlResult, control: controlResult.verdict }
  const result = await run(client, scenario, runOptions)
  const findings = [...result.findings]
  if (controlResult.verdict !== 'PASS')
    findings.push({
      verdict: 'INCONCLUSIVE',
      code: 'CONTROL_FAILED',
      detail: `The healthy control was ${controlResult.verdict}: ${controlResult.findings.map((f) => f.code).join(', ')}.`,
    })
  return {
    ...result,
    findings,
    verdict: verdictOf(findings),
    control: controlResult.verdict,
  }
}
