import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Verification } from '../verify.mjs'
import { PARTIAL_SUMMARY } from '../verify/record.mjs'
import type { Claim } from '../verify/types.mjs'

const VERIFY_FOLDER = join('.recovery-probe', 'verify')

/** Each claim's result, without its evidence. */
export const claimsOf = (
  claims: Pick<
    Claim,
    'id' | 'outcome' | 'reason' | 'waitingFor' | 'criteriaChange'
  >[],
) =>
  claims.map(({ id, outcome, reason, waitingFor, criteriaChange }) => ({
    id,
    outcome,
    reason,
    ...(waitingFor ? { waitingFor } : {}),
    ...(criteriaChange ? { criteriaChange } : {}),
  }))

/** In policy mode, the sentence to repeat first, and what an unverified run waits for. */
export const standingOf = ({
  headline,
  waitingFor,
}: Pick<Verification, 'headline' | 'waitingFor'>) => ({
  ...(headline ? { headline } : {}),
  ...(waitingFor ? { waitingFor } : {}),
})

/** The last verification here: a run in progress or stopped, else the last summary. */
export async function lastVerification() {
  for (const [source, file] of [
    ['partial', PARTIAL_SUMMARY],
    ['summary', 'summary.json'],
  ] as const) {
    const text = await readFile(join(VERIFY_FOLDER, file), 'utf8').catch(
      () => null,
    )
    if (text === null) continue
    const {
      verdict,
      exitCode,
      reasons,
      run,
      claims = [],
      coverage,
      reviewSignals,
      runGaps,
      ...rest
    } = JSON.parse(text)
    return {
      source,
      ...standingOf(rest),
      ...(verdict ? { verdict, exitCode, reasons } : {}),
      run,
      claims: claimsOf(claims),
      ...(coverage ? { coverage } : {}),
      ...(reviewSignals ? { reviewSignals } : {}),
      ...(runGaps ? { runGaps } : {}),
    }
  }
  throw new Error(`No verification has run here yet: ${VERIFY_FOLDER} is empty`)
}
