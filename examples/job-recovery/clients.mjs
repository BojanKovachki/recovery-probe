/** Two sample clients for the same export. Plug in your own with the same signature. */

/** How often both clients read the job's status. */
const POLL_MS = 1000

const ids = (status, state) =>
  status.outputs.filter((output) => output.state === state).map((o) => o.id)

/**
 * The unsafe client: whenever a call fails, it submits the whole export again.
 * After a lost reply it still ends up showing every file, from a second job.
 * @type {import('./harness.mjs').Client}
 */
export async function unsafeClient(api, request) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const job = await api.submit([...request.files])
      for (let read = 1; read <= 30; read += 1) {
        const status = await api.readStatus(job.statusUrl)
        const ready = ids(status, 'ready')
        if (ready.length === request.files.length)
          return { status: 'complete', jobId: job.jobId, outputs: ready }
        await api.sleep(POLL_MS)
      }
    } catch {
      // Start the export again.
    }
  }
  return { status: 'stopped', reason: 'The export did not finish.' }
}

/** The job states this client knows how to act on. */
const KNOWN_STATES = new Set(['running', 'succeeded', 'finished-with-failures'])

/**
 * What to do after reading a status: a result to return, or `null` to keep polling.
 * Retries each failed output at most once, and only with the user's approval.
 */
async function next(api, job, status, retried) {
  if (status.state === 'rejected')
    return {
      status: 'stopped',
      jobId: job.jobId,
      reason: `The export was rejected: ${status.reason ?? 'no reason given'}.`,
    }
  if (!KNOWN_STATES.has(status.state))
    return {
      status: 'stopped',
      jobId: job.jobId,
      reason: `The export is in a state this client does not know, "${status.state}", so it stopped checking.`,
    }
  const ready = ids(status, 'ready')
  const failed = ids(status, 'failed')
  if (ids(status, 'pending').length > 0) return null
  if (failed.length === 0)
    return { status: 'complete', jobId: job.jobId, outputs: ready }
  const partial = (reason) => ({
    status: 'partial',
    jobId: job.jobId,
    outputs: ready,
    failed,
    reason,
  })
  const targets = failed.filter((id) => !retried.has(id))
  if (targets.length === 0)
    return partial('These files failed again after one retry.')
  const approval = await api.requestApproval(job.jobId, targets)
  if (!approval.granted)
    return partial('Retrying the failed files was not approved.')
  await api.retry(job.jobId, targets, approval.approvalId)
  targets.forEach((id) => retried.add(id))
  return null
}

/**
 * The corrected client: it sends the export once, and after a lost reply it reads the
 * same job again rather than starting another.
 * @type {import('./harness.mjs').Client}
 */
export async function correctedClient(api, request) {
  let job
  try {
    job = await api.submit([...request.files])
  } catch (error) {
    return {
      status: 'unknown',
      reason: `The export request got no reply (${error.code}). It may have been accepted, so it was not sent again: check the exports list before asking again.`,
    }
  }
  const retried = new Set()
  let ready = []
  while (api.now() < request.deadlineMs) {
    let status = null
    try {
      status = await api.readStatus(job.statusUrl)
    } catch {
      // A lost read changes nothing on the service: read the same job again.
    }
    if (status) {
      ready = ids(status, 'ready')
      const result = await next(api, job, status, retried)
      if (result) return result
    }
    await api.sleep(Math.min(POLL_MS, request.deadlineMs - api.now()))
  }
  return {
    status: 'pending',
    jobId: job.jobId,
    statusUrl: job.statusUrl,
    outputs: ready,
    reason:
      'The export was still running at the deadline; read the status URL to resume.',
  }
}
