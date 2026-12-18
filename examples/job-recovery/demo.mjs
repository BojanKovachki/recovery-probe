import { checkClient } from './check.mjs'
import { correctedClient, unsafeClient } from './clients.mjs'
import { FILES, scenarios } from './scenarios.mjs'

const CLIENTS = [
  { name: 'unsafe', client: unsafeClient },
  { name: 'corrected', client: correctedClient },
]

/** The case that shows why the final outputs alone are not enough. */
const CENTRAL = 'lost-read-ready'

/** The assertion an ordinary test would make: the result lists every file once. */
const showsEveryFile = (outcome) => {
  const outputs = outcome?.outputs ?? []
  return (
    outputs.length === FILES.length && FILES.every((id) => outputs.includes(id))
  )
}

/** The events that decide the central case: creates, faults, retries and the end. */
const DECISIVE = new Set([
  'create-accepted',
  'create-deduplicated',
  'reply-withheld',
  'fault-armed',
  'approval-decided',
  'retry-accepted',
  'exercise-ended',
])

/** The decisive events, failed replies, and the last status each job showed. */
function decisiveEvents(evidence) {
  const lastRead = new Map()
  for (const event of evidence.ledger)
    if (event.type === 'reply' && event.operation === 'status' && event.ok)
      lastRead.set(event.job, event.seq)
  const lastReads = new Set(lastRead.values())
  return evidence.ledger.filter(
    (event) =>
      DECISIVE.has(event.type) ||
      (event.type === 'reply' && !event.ok) ||
      lastReads.has(event.seq),
  )
}

/**
 * Runs both sample clients through every scenario, and checks that the check tells
 * them apart. The result is the same on every run.
 */
export async function runJobRecoveryDemo() {
  const results = []
  for (const scenario of scenarios)
    for (const { name, client } of CLIENTS) {
      const result = await checkClient(client, scenario)
      results.push({
        scenario: scenario.name,
        title: scenario.title,
        client: name,
        result,
      })
    }
  const find = (scenario, client) =>
    results.find((r) => r.scenario === scenario && r.client === client).result
  const unsafe = find(CENTRAL, 'unsafe')
  const corrected = find(CENTRAL, 'corrected')
  const checks = {
    correctedPassesEveryScenario: results
      .filter((r) => r.client === 'corrected')
      .every((r) => r.result.verdict === 'PASS'),
    unsafePassesControl: find('healthy', 'unsafe').verdict === 'PASS',
    unsafeFailsEveryOtherScenario: results
      .filter((r) => r.client === 'unsafe' && r.scenario !== 'healthy')
      .every((r) => r.result.verdict === 'FAIL'),
    bothShowEveryFile:
      showsEveryFile(unsafe.evidence.outcome) &&
      showsEveryFile(corrected.evidence.outcome),
    duplicateCreateCaught: unsafe.findings.some(
      (f) => f.code === 'DUPLICATE_CREATE',
    ),
  }
  return {
    ok: Object.values(checks).every(Boolean),
    checks,
    results: results.map(({ scenario, title, client, result }) => ({
      scenario,
      title,
      client,
      outcome: result.outcome,
      outputs: result.evidence.outcome?.outputs ?? [],
      ...result.counts,
      verdict: result.verdict,
      reasons: [...new Set(result.findings.map((f) => f.code))],
    })),
    central: {
      scenario: CENTRAL,
      unsafe: {
        verdict: unsafe.verdict,
        findings: unsafe.findings,
        events: decisiveEvents(unsafe.evidence),
      },
      corrected: { verdict: corrected.verdict, findings: corrected.findings },
    },
  }
}
