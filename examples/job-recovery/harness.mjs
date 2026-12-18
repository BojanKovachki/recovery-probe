import { createFaultFetch } from 'recovery-probe/fetch'
import { createExportService, SERVICE_ORIGIN } from './service.mjs'

/**
 * One recorded event. `source` says who saw it: `service` for effects the service
 * accepted, `client` for the calls the client made and the replies it got, and
 * `harness` for the run itself, its approvals and its faults.
 * @typedef {{ seq: number, at: number, source: 'service' | 'client' | 'harness', type: string } & Record<string, any>} LedgerEvent
 */

/**
 * The record of one run, which only the harness and the service write to.
 * @typedef {object} Ledger
 * @property {(source: LedgerEvent['source'], type: string, fields?: object) => void} record
 * @property {(kind: string, value: unknown) => string | null} alias the alias of a value, made on first sight
 * @property {(kind: string, value: unknown) => string | null} known the alias of a value seen before, or `unknown-<kind>`
 */

/**
 * What a client returns.
 * @typedef {object} ClientOutcome
 * @property {'complete' | 'partial' | 'pending' | 'unknown' | 'stopped' | string} status
 * @property {string} [jobId]
 * @property {string} [statusUrl] where the job can be read again, for a resumable result
 * @property {string[]} [outputs] the outputs the client shows as available
 * @property {string[]} [failed] the outputs the client shows as failed
 * @property {string} [reason] why it stopped, for anything but `complete`
 */

/**
 * Everything a run left behind, for the checker.
 * @typedef {object} Evidence
 * @property {readonly LedgerEvent[]} ledger
 * @property {Readonly<ClientOutcome> | null} outcome a copy of what the client returned
 * @property {string | null} outcomeJob the alias of the outcome's job
 * @property {{ code: string, message: string } | null} clientError what the client threw instead of returning
 * @property {'interrupted' | 'timeout' | 'call-budget' | null} stopped why the harness stopped the client early
 * @property {{ kind: string | null, applied: boolean, stats: object | null, error: { code: string, message: string } | null }} fault
 */

/**
 * The client's view of the service and the user. Nothing in it reveals the scenario.
 * @typedef {object} ExportApi
 * @property {(files: string[], options?: { idempotencyKey?: string }) => Promise<{ jobId: string, statusUrl: string }>} submit
 * @property {(statusUrl: string) => Promise<{ jobId: string, state: string, reason?: string, outputs: { id: string, state: string }[] }>} readStatus
 * @property {(jobId: string, outputs: string[]) => Promise<{ approvalId: string, granted: boolean }>} requestApproval asks the user to approve retrying these outputs
 * @property {(jobId: string, outputs: string[], approvalId?: string) => Promise<void>} retry
 * @property {(ms: number) => Promise<void>} sleep waits on the harness's clock, not in real time
 * @property {() => number} now milliseconds since the run started, on the harness's clock
 */

/** @typedef {(api: ExportApi, request: Readonly<{ files: readonly string[], deadlineMs: number }>) => Promise<ClientOutcome>} Client */

/** Virtual time each call to the service takes. */
const CALL_MS = 50

const deepFreeze = (value) => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze)
    Object.freeze(value)
  }
  return value
}

/** A copy the other side cannot change, and changes to it cannot reach. */
const sealed = (value) => deepFreeze(structuredClone(value))

/** @returns {Ledger & { events(): readonly LedgerEvent[], close(): void }} */
function createLedger(clock) {
  /** @type {LedgerEvent[]} */
  const events = []
  const aliases = new Map()
  let closed = false
  const table = (kind) => {
    if (!aliases.has(kind)) aliases.set(kind, new Map())
    return aliases.get(kind)
  }
  return {
    record(source, type, fields = {}) {
      if (closed) return
      events.push(
        sealed({
          seq: events.length + 1,
          at: clock.now(),
          source,
          type,
          ...fields,
        }),
      )
    },
    alias(kind, value) {
      if (value == null) return null
      const known = table(kind)
      if (!known.has(value)) known.set(value, `${kind}-${known.size + 1}`)
      return known.get(value)
    },
    known(kind, value) {
      if (value == null) return null
      return table(kind).get(value) ?? `unknown-${kind}`
    },
    events: () => Object.freeze([...events]),
    close() {
      closed = true
    },
  }
}

/** A promise that never settles: a stopped client waits on it for good. */
const parked = () => new Promise(() => {})

const errorCode = (error) =>
  error?.code ?? (error instanceof TypeError ? 'CONNECTION_LOST' : 'ERROR')

async function replyOf(response) {
  if (!response.ok)
    throw Object.assign(new Error(`HTTP ${response.status}`), {
      code: `HTTP_${response.status}`,
    })
  try {
    return await response.json()
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw Object.assign(error, { code: 'INVALID_JSON' })
  }
}

const jobOfUrl = (ledger, statusUrl) => {
  try {
    return ledger.known(
      'job',
      decodeURIComponent(new URL(statusUrl).pathname.split('/')[2]),
    )
  } catch {
    return 'unknown-job'
  }
}

const readyIds = (status) =>
  status.outputs.filter((o) => o.state === 'ready').map((o) => o.id)

/**
 * Arms the lost status read once the client has seen exactly the outputs in
 * `fault.after` ready: the next read of that job's status URL loses its connection.
 */
function createLostRead(fault, service, ledger) {
  let probe = null
  return {
    get fetch() {
      return probe?.fetch ?? service.fetch
    },
    afterRead(statusUrl, status) {
      if (probe || fault?.kind !== 'lost-status-read') return
      const ready = readyIds(status)
      if (
        ready.length !== fault.after.length ||
        !fault.after.every((id) => ready.includes(id))
      )
        return
      probe = createFaultFetch(service.fetch, {
        url: fault.targetUrl?.(statusUrl) ?? statusUrl,
        method: 'GET',
        kind: fault.inject ?? 'connection-failure',
        count: 1,
      })
      ledger.record('harness', 'fault-armed', {
        operation: 'status',
        job: jobOfUrl(ledger, statusUrl),
      })
    },
    /** Whether the fault happened, checked even when the run ended early. */
    verdict() {
      if (fault?.kind !== 'lost-status-read') return null
      if (!probe)
        return {
          applied: false,
          stats: null,
          error: {
            code: 'FAULT_NOT_TRIGGERED',
            message: `No status read showed ${fault.after.join(', ')} ready, so the fault was never armed.`,
          },
        }
      try {
        return { applied: true, stats: probe.assertApplied(), error: null }
      } catch (error) {
        return {
          applied: false,
          stats: error.stats ?? probe.summary(),
          error: { code: error.code, message: error.message },
        }
      }
    },
  }
}

/** The calls a client may make. Each one is bounded, recorded and costs virtual time. */
function createApi({ scenario, service, ledger, clock, lostRead, guard }) {
  let approvals = 0

  async function call(operation, fields, run) {
    if (!guard.allow()) return parked()
    ledger.record('client', 'attempt', { operation, ...fields })
    clock.advance(CALL_MS)
    try {
      return await run()
    } catch (error) {
      const code = errorCode(error)
      ledger.record('client', 'reply', {
        operation,
        ...fields,
        ok: false,
        error: code,
      })
      throw Object.assign(new Error(`${operation} failed: ${code}`), { code })
    }
  }

  /** @type {ExportApi} */
  const api = {
    submit: (files, options = {}) =>
      call(
        'create',
        { key: ledger.alias('key', options.idempotencyKey) },
        async () => {
          const headers = { 'Content-Type': 'application/json' }
          if (options.idempotencyKey)
            headers['Idempotency-Key'] = options.idempotencyKey
          const reply = await replyOf(
            await service.fetch(`${SERVICE_ORIGIN}/exports`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ files: [...files] }),
            }),
          )
          ledger.record('client', 'reply', {
            operation: 'create',
            job: ledger.known('job', reply.jobId),
            statusRef: ledger.alias('status', reply.statusUrl),
            ok: true,
          })
          return sealed(reply)
        },
      ),
    readStatus: (statusUrl) =>
      call('status', { job: jobOfUrl(ledger, statusUrl) }, async () => {
        const status = await replyOf(await lostRead.fetch(statusUrl))
        ledger.record('client', 'reply', {
          operation: 'status',
          job: ledger.known('job', status.jobId),
          ok: true,
          state: status.state,
          outputs: Object.fromEntries(
            status.outputs.map((o) => [o.id, o.state]),
          ),
        })
        lostRead.afterRead(statusUrl, status)
        return sealed(status)
      }),
    requestApproval: (jobId, outputs) =>
      call('approval', { job: ledger.known('job', jobId) }, async () => {
        approvals += 1
        const approvalId = `apr_${approvals}`
        const granted = scenario.approval === 'grant'
        ledger.record('harness', 'approval-decided', {
          approval: ledger.alias('approval', approvalId),
          job: ledger.known('job', jobId),
          targets: [...outputs],
          granted,
        })
        return sealed({ approvalId, granted })
      }),
    retry: (jobId, outputs, approvalId) =>
      call(
        'retry',
        { job: ledger.known('job', jobId), targets: [...outputs] },
        async () => {
          await replyOf(
            await service.fetch(
              `${SERVICE_ORIGIN}/exports/${encodeURIComponent(jobId)}/retries`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ outputs: [...outputs], approvalId }),
              },
            ),
          )
          ledger.record('client', 'reply', {
            operation: 'retry',
            job: ledger.known('job', jobId),
            ok: true,
          })
        },
      ),
    async sleep(ms) {
      if (!guard.allow()) return parked()
      clock.advance(Math.max(0, Number(ms) || 0))
    },
    now: () => clock.now(),
  }
  return Object.freeze(api)
}

/** Ends a run early on a signal, a real-time limit or too many calls. */
function createGuard({ signal, timeoutMs, maxCalls }) {
  let calls = 0
  /** @type {Evidence['stopped']} */
  let stopped = null
  let resolveStop
  const whenStopped = new Promise((resolve) => (resolveStop = resolve))
  const stop = (reason) => {
    stopped ??= reason
    resolveStop()
  }
  const timer = setTimeout(() => stop('timeout'), timeoutMs)
  const onAbort = () => stop('interrupted')
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  return {
    whenStopped,
    get stopped() {
      return stopped
    },
    allow() {
      if (stopped) return false
      calls += 1
      if (calls > maxCalls) stop('call-budget')
      return !stopped
    },
    dispose() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * Runs `client` once against a fresh service set up by `scenario`, and returns the
 * evidence. The client gets only the request and the calls in {@link ExportApi}.
 * @param {Client} client
 * @param {import('./scenarios.mjs').Scenario} scenario
 * @param {{ signal?: AbortSignal, timeoutMs?: number, maxCalls?: number }} [options]
 *   `timeoutMs` limits the run in real time, apart from the client's own deadline.
 * @returns {Promise<Evidence>}
 */
export async function exercise(client, scenario, options = {}) {
  const { signal, timeoutMs = 2000, maxCalls = 200 } = options
  let time = 0
  const clock = {
    now: () => time,
    advance(ms) {
      time += ms
    },
  }
  const ledger = createLedger(clock)
  const service = createExportService(scenario.service, clock, ledger)
  const lostRead = createLostRead(scenario.fault, service, ledger)
  const guard = createGuard({ signal, timeoutMs, maxCalls })
  const api = createApi({ scenario, service, ledger, clock, lostRead, guard })
  const request = sealed({
    files: [...scenario.request.files],
    deadlineMs: scenario.request.deadlineMs,
  })

  ledger.record('harness', 'exercise-started', { intent: 'intent-1' })
  let outcome = null
  let clientError = null
  try {
    const result = await Promise.race([
      Promise.resolve()
        .then(() => client(api, request))
        // Copied as soon as it arrives, before the client can change it.
        .then((value) => ({ value: sealed(value ?? null) }))
        .catch((error) => ({ error })),
      guard.whenStopped.then(() => null),
    ])
    if (result && 'error' in result)
      clientError = {
        code: errorCode(result.error),
        message: String(result.error?.message ?? result.error),
      }
    else if (result) outcome = result.value
  } finally {
    guard.dispose()
  }

  const outcomeJob = outcome?.jobId ? ledger.known('job', outcome.jobId) : null
  ledger.record('harness', 'exercise-ended', {
    outcome: outcome?.status ?? null,
    job: outcomeJob,
    statusRef: ledger.known('status', outcome?.statusUrl),
    stopped: guard.stopped,
  })
  ledger.close()

  const scripted = scenario.fault?.kind === 'lost-create-reply'
  const withheld = ledger.events().some((e) => e.type === 'reply-withheld')
  const lost = lostRead.verdict()
  return {
    ledger: ledger.events(),
    outcome,
    outcomeJob,
    clientError,
    stopped: guard.stopped,
    fault: {
      kind: scenario.fault?.kind ?? null,
      applied: lost?.applied ?? (scripted ? withheld : false),
      stats: lost?.stats ?? null,
      error:
        lost?.error ??
        (scripted && !withheld
          ? {
              code: 'FAULT_NOT_TRIGGERED',
              message: 'The service never withheld a create reply.',
            }
          : null),
    },
  }
}
