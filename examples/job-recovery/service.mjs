import { createHash } from 'node:crypto'

/** The simulated service's origin: a reserved name that never resolves. */
export const SERVICE_ORIGIN = 'https://jobs.invalid'

/**
 * How one output is scheduled: what it `becomes` `at` milliseconds after the job is
 * accepted, and what each retry of it ends as, `ready` once these run out.
 * @typedef {{ at: number, becomes: 'ready' | 'failed' | 'pending', retries?: ('ready' | 'failed')[] }} OutputPlan
 */

/**
 * What the simulated service does.
 * @typedef {object} ServicePlan
 * @property {Record<string, OutputPlan>} outputs each output's schedule
 * @property {{ at: number, state: string, reason?: string }} [job] a state the whole job moves to, such as a rejection
 * @property {'withheld'} [createReply] accept the first create, then drop its reply
 * @property {boolean} [dedupeCreates] answer a repeated idempotency key with the job it created
 * @property {boolean} [permissiveRetry] let any accepted retry restart every failed output
 */

/** How long a retried output takes to finish. */
const RETRY_MS = 1000

/** A deterministic ID that a client can't guess from the one before it. */
function opaqueId(prefix, n) {
  const hash = createHash('sha256').update(`job-recovery:${n}`).digest('hex')
  return `${prefix}_${hash.slice(0, 12)}`
}

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/** A dropped connection, as fetch reports one. */
const connectionLost = () => new TypeError('fetch failed')

/** An output's state at `now`: retried outputs follow their retry results in order. */
function outputState(output, now) {
  if (output.retriedAt == null)
    return now - output.acceptedAt >= output.plan.at
      ? output.plan.becomes
      : 'pending'
  if (now - output.retriedAt < RETRY_MS) return 'pending'
  return output.plan.retries?.[output.retryCount - 1] ?? 'ready'
}

function jobStatus(job, now) {
  const forced = job.plan.job
  const stopped = forced && now - job.acceptedAt >= forced.at
  // A job moved to another state, such as rejected, makes no more progress.
  const asOf = stopped ? job.acceptedAt + forced.at : now
  const outputs = job.outputs.map((output) => ({
    id: output.id,
    state: outputState(output, asOf),
  }))
  if (stopped)
    return {
      jobId: job.id,
      state: forced.state,
      reason: forced.reason,
      outputs,
    }
  const states = new Set(outputs.map((output) => output.state))
  let state = 'succeeded'
  if (states.has('pending')) state = 'running'
  else if (states.has('failed')) state = 'finished-with-failures'
  return { jobId: job.id, state, outputs }
}

/**
 * A local, in-memory export service. Its `fetch` answers only its own routes on
 * {@link SERVICE_ORIGIN}, refuses every other request and never reaches the network.
 * It records each effect in `ledger` at the moment it accepts it.
 * @param {ServicePlan} plan
 * @param {{ now(): number }} clock
 * @param {import('./harness.mjs').Ledger} ledger
 */
export function createExportService(plan, clock, ledger) {
  /** @type {Map<string, any>} */
  const jobs = new Map()
  /** @type {Map<string, any>} */
  const jobsByKey = new Map()

  function create(body, key) {
    const keyAlias = ledger.alias('key', key)
    if (plan.dedupeCreates && key && jobsByKey.has(key)) {
      const job = jobsByKey.get(key)
      ledger.record('service', 'create-deduplicated', {
        job: ledger.known('job', job.id),
        key: keyAlias,
      })
      return json(200, { jobId: job.id, statusUrl: job.statusUrl })
    }
    const id = opaqueId('exp', jobs.size + 1)
    const acceptedAt = clock.now()
    const job = {
      id,
      plan,
      acceptedAt,
      statusUrl: `${SERVICE_ORIGIN}/exports/${id}/status?include=outputs`,
      outputs: body.files.map((file) => ({
        id: file,
        acceptedAt,
        plan: plan.outputs[file] ?? { at: 0, becomes: 'failed' },
        retriedAt: null,
        retryCount: 0,
      })),
    }
    jobs.set(id, job)
    if (key) jobsByKey.set(key, job)
    ledger.record('service', 'create-accepted', {
      job: ledger.alias('job', id),
      key: keyAlias,
    })
    if (plan.createReply === 'withheld' && jobs.size === 1) {
      ledger.record('service', 'reply-withheld', {
        operation: 'create',
        job: ledger.known('job', id),
      })
      throw connectionLost()
    }
    return json(202, { jobId: id, statusUrl: job.statusUrl })
  }

  function retry(job, body) {
    const now = clock.now()
    const targets = [...body.outputs]
    const states = Object.fromEntries(
      jobStatus(job, now).outputs.map((o) => [o.id, o.state]),
    )
    ledger.record('service', 'retry-accepted', {
      job: ledger.known('job', job.id),
      targets,
      approval: ledger.known('approval', body.approvalId),
    })
    const restart = job.outputs.filter(
      (output) =>
        states[output.id] === 'failed' &&
        (plan.permissiveRetry || targets.includes(output.id)),
    )
    for (const output of restart) {
      output.retriedAt = now
      output.retryCount += 1
    }
    return json(202, { accepted: true })
  }

  const notFound = () => json(404, { error: 'not-found' })

  /**
   * @param {RequestInfo | URL} input
   * @param {RequestInit} [init]
   * @returns {Promise<Response>}
   */
  async function serviceFetch(input, init) {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== SERVICE_ORIGIN) throw connectionLost()
    const [, collection, id, action] = url.pathname.split('/')
    if (collection !== 'exports') return notFound()
    if (!id && request.method === 'POST')
      return create(
        await request.json(),
        request.headers.get('Idempotency-Key'),
      )
    const job = jobs.get(decodeURIComponent(id ?? ''))
    if (!job) return notFound()
    if (action === 'status' && request.method === 'GET')
      return json(200, jobStatus(job, clock.now()))
    if (action === 'retries' && request.method === 'POST')
      return retry(job, await request.json())
    return notFound()
  }

  return { fetch: serviceFetch }
}
