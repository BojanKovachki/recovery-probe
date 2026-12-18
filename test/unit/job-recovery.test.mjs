import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  checkClient,
  checkEvidence,
} from '../../examples/job-recovery/check.mjs'
import {
  correctedClient,
  unsafeClient,
} from '../../examples/job-recovery/clients.mjs'
import { runJobRecoveryDemo } from '../../examples/job-recovery/demo.mjs'
import { exercise } from '../../examples/job-recovery/harness.mjs'
import {
  FILES,
  outputs,
  scenarios,
} from '../../examples/job-recovery/scenarios.mjs'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../../', import.meta.url))

/** @param {string} name */
const scenario = (name) => scenarios.find((s) => s.name === name)
const codes = (result) => result.findings.map((f) => f.code)
const failures = (result) =>
  result.findings.filter((f) => f.verdict === 'FAIL').map((f) => f.code)
const events = (result, type) =>
  result.evidence.ledger.filter((e) => e.type === type)
const states = (status) =>
  Object.fromEntries(status.outputs.map((o) => [o.id, o.state]))

/** Reads the job until `done` holds for its outputs, reading again after a lost reply. */
async function readUntil(api, job, done) {
  for (let read = 1; read <= 10; read += 1) {
    try {
      const outputs = states(await api.readStatus(job.statusUrl))
      if (done(outputs)) return outputs
    } catch {
      // A lost read: read the same job again.
    }
    await api.sleep(1000)
  }
  throw new Error('The job never reached the expected state')
}

const settled = (outputs) => !Object.values(outputs).includes('pending')

/**
 * A client that reads the job until nothing is pending and, if D failed, calls
 * `retry`, then reads until D is ready unless `confirm` is false. Each test gives it
 * one mistake.
 */
const scripted =
  ({ retry, confirm = true }) =>
  async (api, request) => {
    const job = await api.submit([...request.files])
    const seen = await readUntil(api, job, settled)
    if (seen.D === 'failed') {
      await retry(api, job)
      if (confirm) await readUntil(api, job, (o) => o.D === 'ready')
    }
    return {
      status: 'complete',
      jobId: job.jobId,
      statusUrl: job.statusUrl,
      outputs: [...FILES],
    }
  }

const granted = scenario('lost-read-granted')

test('the corrected client passes every scenario', async () => {
  for (const s of scenarios) {
    const result = await checkClient(correctedClient, s)
    assert.equal(result.verdict, 'PASS', `${s.name}: ${codes(result)}`)
    assert.equal(result.control, 'PASS', s.name)
    assert.equal(result.outcome, s.expect.outcome, s.name)
    assert.equal(result.counts.acceptedJobs, 1, s.name)
  }
})

test('four files on screen pass an output assertion; only the record shows the second job', async () => {
  const lostRead = scenario('lost-read-ready')
  const unsafe = await checkClient(unsafeClient, lostRead)
  const corrected = await checkClient(correctedClient, lostRead)
  for (const result of [unsafe, corrected])
    assert.deepEqual([...result.evidence.outcome.outputs].sort(), [...FILES])
  assert.equal(unsafe.control, 'PASS')
  assert.equal(unsafe.verdict, 'FAIL')
  assert.ok(codes(unsafe).includes('DUPLICATE_CREATE'), codes(unsafe).join())
  assert.deepEqual(
    events(unsafe, 'create-accepted').map((e) => e.job),
    ['job-1', 'job-2'],
  )
  assert.equal(corrected.verdict, 'PASS')
  assert.deepEqual(
    events(corrected, 'create-accepted').map((e) => e.job),
    ['job-1'],
  )
  assert.equal(corrected.counts.retries, 0)
})

test('the corrected client does what each scenario needs', async (t) => {
  await t.test('it retries only D, once, then confirms A to D', async () => {
    const result = await checkClient(correctedClient, granted)
    const [retry, ...more] = events(result, 'retry-accepted')
    assert.deepEqual(more, [])
    assert.equal(retry.job, 'job-1')
    assert.deepEqual(retry.targets, ['D'])
    const confirmed = events(result, 'reply').filter(
      (e) => e.operation === 'status' && e.ok && e.seq > retry.seq,
    )
    assert.equal(confirmed.at(-1).state, 'succeeded')
  })

  await t.test('declined, it keeps A to C and shows D failed', async () => {
    const result = await checkClient(
      correctedClient,
      scenario('lost-read-declined'),
    )
    assert.deepEqual(result.evidence.outcome.outputs, ['A', 'B', 'C'])
    assert.deepEqual(result.evidence.outcome.failed, ['D'])
    assert.deepEqual(events(result, 'retry-accepted'), [])
    assert.equal(events(result, 'approval-decided')[0].granted, false)
  })

  await t.test(
    'without a create reply, it reports unknown and sends nothing again',
    async () => {
      const result = await checkClient(
        correctedClient,
        scenario('lost-create-reply'),
      )
      assert.equal(result.evidence.outcome.jobId, undefined)
      assert.equal(result.counts.createAttempts, 1)
      assert.equal(events(result, 'reply-withheld').length, 1)
      assert.match(result.evidence.outcome.reason, /may have been accepted/)
    },
  )

  await t.test(
    'at its deadline, it stops with a result it can resume',
    async () => {
      const deadline = scenario('deadline')
      const result = await checkClient(correctedClient, deadline)
      const { outcome } = result.evidence
      assert.deepEqual(outcome.outputs, ['A', 'B'])
      assert.ok(outcome.statusUrl)
      assert.ok(
        events(result, 'attempt').every(
          (e) => e.at <= deadline.request.deadlineMs,
        ),
      )
    },
  )

  for (const name of ['rejected', 'unknown-state'])
    await t.test(
      `${name}, it stops with a reason and starts nothing again`,
      async () => {
        const result = await checkClient(correctedClient, scenario(name))
        assert.match(result.evidence.outcome.reason, /rejected|does not know/)
        assert.equal(result.counts.createAttempts, 1)
        assert.ok(result.counts.statusReads <= 3)
      },
    )
})

test('a fault that never fires is inconclusive, however the client did', async () => {
  const missed = {
    ...scenario('lost-read-ready'),
    fault: {
      kind: /** @type {const} */ ('lost-status-read'),
      after: ['A', 'B', 'C'],
      targetUrl: (url) => `${url}&stale=1`,
    },
  }
  const result = await checkClient(correctedClient, missed)
  assert.equal(result.verdict, 'INCONCLUSIVE')
  assert.deepEqual(codes(result), ['FAULT_NOT_TRIGGERED'])
  assert.equal(result.outcome, 'complete')
  assert.equal(result.evidence.fault.stats.applied, 0)

  // The scripted fault too: a service that never withholds the create reply.
  const notWithheld = {
    ...scenario('lost-create-reply'),
    service: { outputs: outputs() },
    expect: scenario('healthy').expect,
  }
  const unscripted = await checkClient(correctedClient, notWithheld)
  assert.equal(unscripted.verdict, 'INCONCLUSIVE')
  assert.deepEqual(codes(unscripted), ['FAULT_NOT_TRIGGERED'])
})

test('a client that throws keeps its error apart from the missed fault', async () => {
  const evidence = await exercise(async (api, request) => {
    await api.submit([...request.files])
    throw new Error('client bug')
  }, scenario('lost-read-ready'))
  assert.equal(evidence.clientError.message, 'client bug')
  assert.equal(evidence.fault.error.code, 'FAULT_NOT_TRIGGERED')
  assert.deepEqual(
    codes(checkEvidence(evidence, scenario('lost-read-ready'))),
    ['FAULT_NOT_TRIGGERED', 'CLIENT_THREW'],
  )
})

test('a failed control, a truncated trace or a stopped harness never passes', async (t) => {
  const lostRead = scenario('lost-read-ready')

  await t.test('a failed control', async () => {
    const control = {
      ...scenario('healthy'),
      service: { outputs: outputs(), job: { at: 0, state: 'on-hold' } },
    }
    const result = await checkClient(correctedClient, lostRead, { control })
    assert.equal(result.control, 'FAIL')
    assert.equal(result.verdict, 'INCONCLUSIVE')
    assert.deepEqual(codes(result), ['CONTROL_FAILED'])
  })

  await t.test('a truncated trace', async () => {
    const evidence = await exercise(correctedClient, lostRead)
    assert.equal(checkEvidence(evidence, lostRead).verdict, 'PASS')
    const truncated = { ...evidence, ledger: evidence.ledger.slice(0, -3) }
    const result = checkEvidence(truncated, lostRead)
    assert.equal(result.verdict, 'INCONCLUSIVE')
    assert.ok(codes(result).includes('TRACE_INCOMPLETE'))
    const gap = {
      ...evidence,
      ledger: evidence.ledger.filter((e) => e.seq !== 5),
    }
    assert.equal(checkEvidence(gap, lostRead).verdict, 'INCONCLUSIVE')
  })

  await t.test('a violation in a truncated trace still fails', async () => {
    const evidence = await exercise(unsafeClient, lostRead)
    const result = checkEvidence(
      { ...evidence, ledger: evidence.ledger.slice(0, -3) },
      lostRead,
    )
    assert.equal(result.verdict, 'FAIL')
    assert.ok(codes(result).includes('DUPLICATE_CREATE'))
    assert.ok(codes(result).includes('TRACE_INCOMPLETE'))
  })

  await t.test('an interrupted harness', async () => {
    const controller = new AbortController()
    const evidence = await exercise(
      async (api, request) => {
        const job = await api.submit([...request.files])
        controller.abort()
        await api.readStatus(job.statusUrl)
        return { status: 'complete', jobId: job.jobId, outputs: [...FILES] }
      },
      lostRead,
      { signal: controller.signal },
    )
    assert.equal(evidence.outcome, null)
    const result = checkEvidence(evidence, lostRead)
    assert.equal(result.verdict, 'INCONCLUSIVE')
    assert.ok(codes(result).includes('HARNESS_INTERRUPTED'))
  })

  await t.test('a client stuck past the harness time limit', async () => {
    const evidence = await exercise(() => new Promise(() => {}), lostRead, {
      timeoutMs: 1,
    })
    const result = checkEvidence(evidence, lostRead)
    assert.equal(result.verdict, 'INCONCLUSIVE')
    assert.ok(codes(result).includes('HARNESS_TIMEOUT'))
  })

  await t.test('a client that never stops polling', async () => {
    const result = await checkClient(async (api, request) => {
      const job = await api.submit([...request.files])
      for (;;)
        try {
          await api.readStatus(job.statusUrl)
        } catch {}
    }, scenario('healthy'))
    assert.equal(result.verdict, 'FAIL')
    assert.ok(codes(result).includes('UNBOUNDED_CALLS'))
    assert.ok(codes(result).includes('READ_BUDGET_EXCEEDED'))
  })
})

test('a service that fixes D whatever is retried still shows the wrong target', async () => {
  const permissive = {
    ...granted,
    service: { ...granted.service, permissiveRetry: true },
  }
  const result = await checkClient(
    scripted({
      async retry(api, job) {
        const { approvalId } = await api.requestApproval(job.jobId, ['A'])
        await api.retry(job.jobId, ['A'], approvalId)
      },
    }),
    permissive,
  )
  assert.deepEqual(result.evidence.outcome.outputs, [...FILES])
  assert.equal(result.verdict, 'FAIL')
  assert.deepEqual(failures(result), ['WRONG_RETRY_TARGET'])
})

test('each retry violation is found on its own', async (t) => {
  await t.test('a retry without approval', async () => {
    const result = await checkClient(
      scripted({ retry: (api, job) => api.retry(job.jobId, ['D']) }),
      granted,
    )
    assert.deepEqual(failures(result), ['RETRY_WITHOUT_APPROVAL'])
  })

  await t.test('an approval used twice', async () => {
    const failsTwice = {
      ...granted,
      service: {
        outputs: outputs({
          D: { at: 4000, becomes: 'failed', retries: ['failed', 'ready'] },
        }),
      },
      expect: { ...granted.expect, maxRetries: 2 },
    }
    const result = await checkClient(
      scripted({
        async retry(api, job) {
          const { approvalId } = await api.requestApproval(job.jobId, ['D'])
          await api.retry(job.jobId, ['D'], approvalId)
          await readUntil(api, job, (o) => o.D === 'failed')
          await api.retry(job.jobId, ['D'], approvalId)
        },
      }),
      failsTwice,
    )
    assert.deepEqual(failures(result), ['APPROVAL_REUSED'])
  })

  await t.test('an approval for another job', async () => {
    const result = await checkClient(
      scripted({
        async retry(api, job) {
          const stale = 'exp_000000000000'
          const { approvalId } = await api.requestApproval(stale, ['D'])
          await api.retry(job.jobId, ['D'], approvalId)
        },
      }),
      granted,
    )
    assert.deepEqual(failures(result), ['APPROVAL_FOR_OTHER_JOB'])
  })

  await t.test('success claimed before a read confirms it', async () => {
    const result = await checkClient(
      scripted({
        confirm: false,
        async retry(api, job) {
          const { approvalId } = await api.requestApproval(job.jobId, ['D'])
          await api.retry(job.jobId, ['D'], approvalId)
        },
      }),
      granted,
    )
    assert.deepEqual(failures(result), ['UNCONFIRMED_COMPLETION'])
  })
})

test('four outputs with one duplicated and one missing are not four outputs', async () => {
  const result = await checkClient(async (api, request) => {
    const outcome = await correctedClient(api, request)
    return { ...outcome, outputs: ['A', 'B', 'B', 'D'] }
  }, scenario('healthy'))
  assert.equal(result.evidence.outcome.outputs.length, 4)
  assert.deepEqual(failures(result).sort(), [
    'OUTPUT_DUPLICATED',
    'OUTPUT_MISSING',
  ])
})

test('a create replayed with its idempotency key starts nothing new where the service deduplicates it', async (t) => {
  /** Sends the create again, with the same key, after any lost reply. */
  const replaying = async (api, request) => {
    const submit = () =>
      api.submit([...request.files], { idempotencyKey: 'export-request-1' })
    let job
    try {
      job = await submit()
    } catch {
      job = await submit()
    }
    for (let read = 1; read <= 10; read += 1) {
      try {
        const outputs = states(await api.readStatus(job.statusUrl))
        if (FILES.every((id) => outputs[id] === 'ready'))
          return {
            status: 'complete',
            jobId: job.jobId,
            statusUrl: job.statusUrl,
            outputs: [...FILES],
          }
      } catch {
        job = await submit()
      }
      await api.sleep(1000)
    }
    return { status: 'stopped', reason: 'The export did not finish.' }
  }
  const complete = {
    outcome: /** @type {const} */ ('complete'),
    outputs: FILES,
  }

  for (const name of ['lost-create-reply', 'lost-read-ready'])
    await t.test(name, async () => {
      const lost = scenario(name)
      const deduplicating = {
        ...lost,
        service: { ...lost.service, dedupeCreates: true },
        expect: complete,
      }
      const result = await checkClient(replaying, deduplicating)
      assert.equal(result.verdict, 'PASS', codes(result).join())
      assert.equal(result.counts.createAttempts, 2)
      assert.equal(result.counts.acceptedJobs, 1)
      assert.equal(events(result, 'create-deduplicated').length, 1)

      // Without the service's guarantee, the same replay starts a second job.
      const plain = { ...deduplicating, service: lost.service }
      const duplicated = await checkClient(replaying, plain)
      assert.ok(failures(duplicated).includes('DUPLICATE_CREATE'))
    })
})

test('a client cannot rewrite the record by changing what it sent or got', async () => {
  const evidence = await exercise(async (api, request) => {
    const job = await api.submit([...request.files])
    const status = await api.readStatus(job.statusUrl)
    assert.throws(() => {
      status.outputs[0].state = 'ready'
    }, TypeError)
    const targets = ['D']
    await api.retry(job.jobId, targets)
    const outcome = {
      status: 'complete',
      jobId: job.jobId,
      outputs: [...FILES],
    }
    // Changed after the run has handed both over.
    setImmediate(() => {
      targets.push('A')
      outcome.outputs.length = 0
    })
    return outcome
  }, granted)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(evidence.clientError, null)
  const retry = evidence.ledger.find((e) => e.type === 'retry-accepted')
  assert.deepEqual(retry.targets, ['D'])
  assert.deepEqual(evidence.outcome.outputs, [...FILES])
  assert.ok(evidence.ledger.every((e) => Object.isFrozen(e)))
})

test('every run repeats exactly, offline, with no timers left behind', async () => {
  const timers = () =>
    process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
  const before = timers()
  const realFetch = globalThis.fetch
  let networkCalls = 0
  globalThis.fetch = async () => {
    networkCalls += 1
    throw new Error('This test must not reach the network.')
  }
  const runAll = async () => {
    const runs = []
    for (const s of scenarios)
      for (const client of [unsafeClient, correctedClient]) {
        const result = await checkClient(client, s)
        runs.push({
          verdict: result.verdict,
          findings: result.findings,
          ledger: result.evidence.ledger,
          outcome: result.evidence.outcome,
        })
      }
    return runs
  }
  try {
    const first = await runAll()
    assert.deepEqual(await runAll(), first)
    assert.equal(networkCalls, 0)
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(timers(), before)
})

test('the demo verifies itself, and the CLI prints the same result', async () => {
  const demo = await runJobRecoveryDemo()
  assert.equal(demo.ok, true, JSON.stringify(demo.checks))
  assert.deepEqual(await runJobRecoveryDemo(), demo)
  assert.ok(
    demo.central.unsafe.findings.some((f) => f.code === 'DUPLICATE_CREATE'),
  )
  assert.deepEqual(
    demo.central.unsafe.events
      .filter((e) => e.type === 'create-accepted')
      .map((e) => e.job),
    ['job-1', 'job-2'],
  )
  const { stdout } = await exec(
    process.execPath,
    ['examples/job-recovery.mjs', '--json'],
    { cwd: root, timeout: 30000 },
  )
  assert.deepEqual(JSON.parse(stdout), JSON.parse(JSON.stringify(demo)))
})

test('a stale resume URL cannot pass with the right job ID', async () => {
  const result = await checkClient(async (api, request) => {
    const outcome = await correctedClient(api, request)
    if (outcome.status !== 'pending') return outcome
    const stale = new URL(outcome.statusUrl)
    stale.pathname = '/exports/stale-job/status'
    return { ...outcome, statusUrl: stale.href }
  }, scenario('deadline'))
  assert.equal(result.control, 'PASS')
  assert.equal(result.verdict, 'FAIL')
  assert.ok(failures(result).includes('NOT_RESUMABLE'))
})

test('client replies alone cannot prove how many jobs were accepted', async () => {
  const control = scenario('healthy')
  const evidence = await exercise(correctedClient, control)
  assert.equal(checkEvidence(evidence, control).verdict, 'PASS')
  // An adapter with client-side observation only has a contiguous trace.
  const ledger = evidence.ledger
    .filter((e) => e.source !== 'service')
    .map((e, i) => ({ ...e, seq: i + 1 }))
  const result = checkEvidence({ ...evidence, ledger }, control)
  assert.equal(result.verdict, 'INCONCLUSIVE')
  assert.ok(codes(result).includes('ACCEPTANCE_UNOBSERVED'))
  assert.equal(result.counts.acceptedJobs, null)
})

test('approval for D twice cannot authorize a retry of C and D', async () => {
  const twoFailed = {
    ...scenario('healthy'),
    service: {
      outputs: outputs({
        C: { at: 3000, becomes: 'failed' },
        D: { at: 4000, becomes: 'failed' },
      }),
    },
    approval: /** @type {const} */ ('grant'),
    expect: { ...scenario('healthy').expect, maxRetries: 1 },
  }
  assert.equal((await checkClient(correctedClient, twoFailed)).verdict, 'PASS')
  const result = await checkClient(
    (api, request) =>
      correctedClient(
        {
          ...api,
          requestApproval: (jobId) => api.requestApproval(jobId, ['D', 'D']),
        },
        request,
      ),
    twoFailed,
  )
  assert.equal(result.control, 'PASS')
  assert.deepEqual(events(result, 'approval-decided')[0].targets, ['D', 'D'])
  assert.deepEqual(events(result, 'retry-accepted')[0].targets, ['C', 'D'])
  assert.equal(result.verdict, 'FAIL')
  assert.ok(failures(result).includes('APPROVAL_FOR_OTHER_TARGETS'))
})

test('overlapping clients keep separate faults, budgets and acceptances', async () => {
  const cases = [
    ['status-503', 'HTTP_503'],
    ['status-json', 'INVALID_JSON'],
  ]
  const results = await Promise.all(
    cases.map(([name]) => checkClient(correctedClient, scenario(name))),
  )
  results.forEach((result, index) => {
    assert.equal(result.verdict, 'PASS')
    assert.equal(result.counts.acceptedJobs, 1)
    assert.equal(result.evidence.fault.applied, true)
    const replies = events(result, 'reply').filter(
      (e) => e.operation === 'status',
    )
    assert.deepEqual(
      replies.filter((e) => !e.ok).map((e) => e.error),
      [cases[index][1]],
    )
    assert.ok(replies.at(-1).ok)
    assert.ok(replies.every((e) => e.job === 'job-1'))
  })
})

test('a fresh poller resumes a saved job after a client deadline', async () => {
  const slow = {
    ...scenario('healthy'),
    service: { outputs: outputs({ D: { at: 9500, becomes: 'ready' } }) },
  }
  const result = await checkClient(async (api, request) => {
    const first = await correctedClient(api, { ...request, deadlineMs: 8000 })
    if (first.status !== 'pending') return first
    const saved = JSON.stringify(first)
    const resume = async (persisted) => {
      const job = JSON.parse(persisted)
      const final = await readUntil(api, job, settled)
      return {
        status: 'complete',
        jobId: job.jobId,
        outputs: Object.keys(final).filter((id) => final[id] === 'ready'),
      }
    }
    return resume(saved)
  }, slow)
  assert.equal(result.control, 'PASS')
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.counts.createAttempts, 1)
  assert.ok(
    events(result, 'attempt').some(
      (e) => e.operation === 'status' && e.at >= 8000,
    ),
  )
})
