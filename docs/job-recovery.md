# Job recovery

When a client loses a reply, does it recover the original job, or does it silently start the work again? This example answers that for an asynchronous batch export of four files, A to D. It runs a client against a local simulated service, then checks the client's result against the service's own record of the work it accepted.

```bash
npm run build
node examples/job-recovery.mjs
```

From an installed package, run `node node_modules/recovery-probe/examples/job-recovery.mjs`. It needs no browser and no network. Add `--json` for the same result as JSON, which is identical on every run, or import `runJobRecoveryDemo()` from `examples/job-recovery/demo.mjs`. It exits with 0 only when the check catches the unsafe client and passes the corrected one.

## Why four files on screen are not enough

A user asks for one export. The client sees A, B and C ready, and then its next status read loses its connection. The unsafe client submits the whole export again, polls the new job and shows all four files. A test that checks the files passes for it, just as it does for the corrected client:

```js
assert.deepEqual(outcome.outputs.sort(), ['A', 'B', 'C', 'D']) // passes for both
```

The service's record tells them apart. These are the decisive events from the unsafe client's run, as the demo prints them:

```
#3     50 ms  service  create-accepted  job=job-1
#16  3250 ms  client   reply  operation=status job=job-1 ok=true state=running outputs={"A":"ready","B":"ready","C":"ready","D":"pending"}
#17  3250 ms  harness  fault-armed  operation=status job=job-1
#19  4300 ms  client   reply  operation=status job=job-1 ok=false error=CONNECTION_LOST
#21  4350 ms  service  create-accepted  job=job-2
#37  8600 ms  client   reply  operation=status job=job-2 ok=true state=succeeded outputs={"A":"ready","B":"ready","C":"ready","D":"ready"}
#38  8600 ms  harness  exercise-ended  outcome=complete job=job-2
```

The service accepted two jobs for one request, so the check fails the unsafe client with `DUPLICATE_CREATE`, and with `NOT_RECONCILED` because it never read job-1 again. The corrected client reads job-1 again, finds D ready and passes.

## What is simulated

- **The service** is an in-memory `fetch` function for `https://jobs.invalid`, a name that never resolves. It answers only its own routes, refuses every other request and never calls the global `fetch`. Its outputs become ready, fail or stay pending on a schedule each scenario sets.
- **Time** is the harness's clock: each call takes 50 ms, and the client's `sleep` moves the clock on without waiting, so a run that spans 20 seconds takes milliseconds.
- **A lost status read** uses `createFaultFetch` from `recovery-probe/fetch`. Once a status read shows A, B and C ready and D not yet, the harness arms one `connection-failure` on that job's exact status URL, query string included. Two more scenarios use that same trigger for an HTTP 503 or malformed JSON. The next read of it fails before it reaches the service. `assertApplied()` is checked after every run, even one that ended early, and a fault that never fired makes the run inconclusive.
- **A lost create reply** is scripted in the service: it accepts and records the job, then drops the reply. A network fault can't do this, because it stops the request before the service sees it.

### A lost read is not a lost create reply

A status read changes nothing, so after losing one the client can read the same job again and carry on from there. A lost create reply is different: the job may or may not exist, and the client has no ID to look it up by. Sending the create again starts a second job, unless the service promises to recognize the repeat by its idempotency key. Without such a promise, or a lookup the client can trust, the correct result is `unknown`, with a reason, and no second create.

## Verdicts and findings

The client's result (`complete`, `partial`, `pending`, `unknown` or `stopped`) is reported apart from the verdict. An `unknown` outcome passes when the run proves the client stopped safely.

| Verdict | Meaning |
| --- | --- |
| `PASS` | Complete evidence satisfies every rule, including a safe stop where one is expected. |
| `FAIL` | The evidence shows a rule was broken. |
| `INCONCLUSIVE` | A failed control, a fault that never fired, an interrupted or timed-out harness, or an incomplete trace kept the run from being verified. |

A proven violation fails the run even when something else is inconclusive. A rule that rests on something the trace does not show, such as a read confirming completion, only fails on a complete trace; on an incomplete one it is inconclusive, since the event may be in the missing part.

| Finding | What it means |
| --- | --- |
| `DUPLICATE_CREATE` | The service accepted more than one job for one request. A create it deduplicated by idempotency key doesn't count. |
| `NOT_RECONCILED` | After a lost status read, the client created a job or retried before reading the original job again, or reported it complete or partial without reading it again. |
| `GUESSED_JOB_ID` | The result names a job ID no create reply gave the client. |
| `RETRY_WITHOUT_APPROVAL` | A retry had no approval, or a declined one. |
| `APPROVAL_FOR_OTHER_JOB`, `APPROVAL_FOR_OTHER_TARGETS` | The approval was for another job, or other outputs. |
| `APPROVAL_REUSED` | One approval was used for a second retry. |
| `WRONG_RETRY_TARGET` | A retried output wasn't shown failed on that job since its last retry. |
| `UNCONFIRMED_COMPLETION` | The client reported `complete` without a status read, after its last retry, showing every output it listed ready. |
| `OUTPUT_MISSING`, `OUTPUT_DUPLICATED`, `OUTPUT_UNEXPECTED`, `OUTPUT_ORDER` | The outputs or failures listed differ from the expected IDs. A substituted ID shows as one missing and one unexpected. Order is checked only when the scenario sets `ordered`. |
| `OUTCOME_MISMATCH`, `NO_REASON`, `NOT_RESUMABLE` | The wrong result, a stop without a reason, or a pending result without the matching job ID and status URL. |
| `READ_BUDGET_EXCEEDED`, `RETRY_BUDGET_EXCEEDED`, `DEADLINE_EXCEEDED`, `UNBOUNDED_CALLS` | Too many reads or retries, a call after the client's deadline, or calls until the harness stopped the client. |
| `CLIENT_THREW`, `NO_OUTCOME` | The client threw, or returned nothing. |
| `ACCEPTANCE_UNOBSERVED` | Inconclusive when the service record cannot establish the accepted job count. The count is then `null`. |
| `FAULT_NOT_TRIGGERED`, `CONTROL_FAILED`, `TRACE_INCOMPLETE`, `HARNESS_INTERRUPTED`, `HARNESS_TIMEOUT` | Inconclusive: the planned fault didn't happen, the healthy control didn't pass, or the run can't be verified. |

Every scenario runs after the healthy control, each on a fresh service. A client that fails the control can still fail a scenario, but it can't pass one.

## Scenarios

| Scenario | What the corrected client does |
| --- | --- |
| Healthy control | One job, A to D, no retry. Both clients pass. |
| Lost status read, D already ready | Reads the same job again and returns A to D, with no second create and no retry. |
| HTTP 503 or malformed JSON during polling | Reads the original job again within the budget. |
| Lost status read, D failed, approval declined | Keeps A to C, reports D failed and stops without a retry. |
| Lost status read, D failed, approval granted | Retries only D, once, and confirms A to D on the same job. |
| Create accepted, reply lost | Reports `unknown`, with no job ID and no second create. |
| Still pending at the client deadline | Stops at its deadline with what is ready and the job to resume. |
| Terminal rejection, unknown status | Stops with the reason, without polling on or starting again. |

Approval is this example's policy: the user must approve retrying exactly the failed outputs of that job, once. The harness answers each request for approval as the scenario says.

## Check your own client

A client is a function `(api, request) => Promise<result>`. `request` holds `files` and `deadlineMs`, and nothing else about the scenario. `api` is all the client can reach:

| Call | Does |
| --- | --- |
| `submit(files, { idempotencyKey })` | Starts an export and returns `{ jobId, statusUrl }`. |
| `readStatus(statusUrl)` | Returns `{ jobId, state, reason, outputs: [{ id, state }] }`. |
| `requestApproval(jobId, outputs)` | Asks the user to approve a retry, and returns `{ approvalId, granted }`. |
| `retry(jobId, outputs, approvalId)` | Retries those outputs. |
| `sleep(ms)`, `now()` | Waits, and reads the time, on the harness's clock. |

A failed call throws an error whose `code` is `CONNECTION_LOST` or `HTTP_<status>`. The result is `{ status, jobId, statusUrl, outputs, failed, reason }`.

The outputs become ready a second apart, so a client that reads its status less often than once a second may never see A, B and C ready without D. Its lost-read runs are then inconclusive with `FAULT_NOT_TRIGGERED`. Space the outputs further apart in `scenarios.mjs` to suit it.

The checker isn't a package export. Copy [`examples/job-recovery/`](../examples/job-recovery/) into your tests, or import it by path, and pass your client in place of the samples. The checker doesn't change:

```js
import assert from 'node:assert/strict'
import { checkClient } from './job-recovery/check.mjs'
import { scenarios } from './job-recovery/scenarios.mjs'

for (const scenario of scenarios) {
  const result = await checkClient(myClient, scenario)
  assert.equal(result.verdict, 'PASS', result.findings.map((f) => `${f.code}: ${f.detail}`).join('\n'))
}
```

To check a client written against your own service's API, give it an adapter that turns these calls into its own. For another workload, change `service.mjs` and the calls in `harness.mjs`, and keep the events the rules read: `create-accepted`, the client's `attempt` and `reply` events, `approval-decided` and `retry-accepted`. Each scenario's `expect` sets the outcome, outputs and bounds it should end with.

### Reuse the checker with an existing SDK

If the SDK accepts a fetch implementation, keep its submit and polling logic intact. Point it at a local service through that transport. Record attempts at the transport boundary and accepted work inside the service. When testing a lost acknowledgement, drop the reply **after** the service records the job.

For a different protocol you can adapt the observations instead of rewriting the client. Pass the resulting `Evidence` and `Scenario` objects to `checkEvidence` in `check.mjs`. See the types in `harness.mjs` and `scenarios.mjs`. Start and end the trace explicitly, number events consecutively, and use the same opaque job aliases on both sides. Record a service decision for each create attempt, including deduplicated ones. When testing resume, use a matching opaque `statusRef` on the create reply and the pending result's final event. Keep actual URLs out of the report.

Run a healthy control separately before interpreting a custom trace. A client log alone cannot prove how many jobs the service accepted. The checker can identify missing decisions but cannot authenticate the records you supply. A second accepted job in a fixture that does no deduplication says nothing about a live service's billing.

## What it proves, and where it stops

For each scripted condition, the run shows how many jobs the service accepted, which job the client read after a lost reply, which outputs it retried and with what approval, and whether a status read confirmed its result. The verdicts come from that record and the client's result, and not from which client ran.

It stops at the fixture. The simulated service is a model: a real service's deduplication, retries and timing may differ, so check the fixture against your service's contract. It doesn't cover a lost retry reply, several clients sharing a job, or real network timing, and it tests a client function, not a user interface.
