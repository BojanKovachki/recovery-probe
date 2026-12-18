// Does a client that loses a reply recover the original job, or start the work again?
// Runs an unsafe and a corrected client against a local simulated export service.
// Usage: node examples/job-recovery.mjs [--json]
import { runJobRecoveryDemo } from './job-recovery/demo.mjs'

const demo = await runJobRecoveryDemo()

const table = (rows) => {
  const widths = rows[0].map((_, i) =>
    Math.max(...rows.map((row) => String(row[i]).length)),
  )
  return rows
    .map((row) =>
      row
        .map((cell, i) => String(cell).padEnd(widths[i]))
        .join('  ')
        .trimEnd(),
    )
    .join('\n')
}

function eventLine(event) {
  const { seq, at, source, type, ...fields } = event
  const details = Object.entries(fields)
    .filter(([, value]) => value != null)
    .map(
      ([key, value]) =>
        `${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`,
    )
    .join(' ')
  return `  #${seq}  ${String(at).padStart(5)} ms  ${source.padEnd(7)}  ${type}  ${details}`
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(demo, null, 2))
} else {
  console.log(
    'One export of four files, A to D, from two clients in eight conditions.\n',
  )
  console.log(
    table([
      [
        'Scenario',
        'Client',
        'Outcome',
        'Accepted creates',
        'Retries',
        'Verdict',
        'Reasons',
      ],
      ...demo.results.map((r) => [
        r.title,
        r.client,
        r.outcome ?? '-',
        r.acceptedJobs,
        r.retries,
        r.verdict,
        r.reasons.join(', ') || '-',
      ]),
    ]),
  )
  const { unsafe, corrected } = demo.central
  console.log(
    '\nLost status read, D already ready: both clients show A, B, C and D.',
  )
  console.log(
    `An assertion on the final files passes for both. The independent check: unsafe ${unsafe.verdict}, corrected ${corrected.verdict}.`,
  )
  for (const finding of unsafe.findings)
    console.log(`  ${finding.code}: ${finding.detail}`)
  console.log('\nDecisive events for the unsafe client:')
  for (const event of unsafe.events) console.log(eventLine(event))
  console.log(
    demo.ok
      ? '\nDemonstration verified: the check catches the unsafe client and passes the corrected one.'
      : `\nDemonstration NOT verified: ${Object.entries(demo.checks)
          .filter(([, held]) => !held)
          .map(([name]) => name)
          .join(', ')}`,
  )
}
process.exitCode = demo.ok ? 0 : 1
