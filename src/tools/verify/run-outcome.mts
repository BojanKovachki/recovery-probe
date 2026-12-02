import {
  decideRun,
  runWaitingFor,
  waitingForCode,
  type ExecutionStatus,
  type WaitingFor,
} from './rules.mjs'
import { reasonOf } from './summary.mjs'
import type { Claim, FileCoverage, ReviewSignal } from './types.mjs'

/** What blocks VERIFIED whatever the claims say: files no claim covers, and changed tests. */
export interface Blocking {
  uncovered: string[]
  changedTests: string[]
}

interface RunContext extends Blocking {
  policyRecorded: boolean
  /** Gaps that concern the whole run, such as BASE_NOT_ON_REMOTE. */
  runGaps: string[]
  /** Every changed file, and what checked it. */
  files: FileCoverage[]
  signals: ReviewSignal[]
  /** The approved policy turned the suspect scan off. */
  scanOff?: boolean
}

/** One reason per unverified claim, run-level gap, and what else blocks the run. */
const reasonsOf = (
  claims: Claim[],
  { runGaps, uncovered, changedTests }: RunContext,
) => [
  ...claims
    .filter((claim) => claim.outcome !== 'VERIFIED')
    .map((claim) => `${claim.id}: ${reasonOf(claim)}`),
  ...runGaps,
  ...(uncovered.length
    ? [
        `${uncovered.length} changed file(s) no claim covers: ${uncovered.join(', ')}`,
      ]
    : []),
  ...(changedTests.length
    ? [
        `${changedTests.length} test file(s) changed or deleted, which a person must approve on the base: ${changedTests.join(', ')}`,
      ]
    : []),
]

const LISTED = 3

/** Up to three names in backticks, and how many more. */
const listed = (names: string[]) => {
  const shown = names.slice(0, LISTED).map((name) => `\`${name}\``)
  const more = names.length - LISTED
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ')
}

const counted = (n: number, noun: string) => (n === 1 ? noun : `${noun}s`)

/** What follows a claim's reason code in its gaps, such as an open question. */
const detailOf = (claim: Claim) =>
  claim.gaps
    .find((gap) => gap.startsWith(`${claim.reason}: `))
    ?.slice(claim.reason.length + 2)

/** The new ignore comments a person approves, when the scan waits for them. */
const commentsToApprove = (waiting: Claim[], signals: ReviewSignal[]) =>
  waiting.some((claim) => claim.reason === 'IGNORE_COMMENT_ADDED')
    ? (signals.find((signal) => signal.code === 'IGNORE_COMMENT_ADDED')
        ?.paths ?? [])
    : []

/** What a person must decide before the change counts as done, one phrase each. */
function decisions(
  claims: Claim[],
  { runGaps, uncovered, changedTests, signals }: RunContext,
): string[] {
  const waiting = claims.filter((claim) => claim.waitingFor === 'person')
  const ids = (reason: string) =>
    waiting.filter((claim) => claim.reason === reason).map((claim) => claim.id)
  // A check's changed inputs list its changed tests too, which have their own phrase.
  const inputs = [
    ...new Set(
      waiting
        .filter((claim) => claim.reason === 'CHECK_INPUT_CHANGED')
        .flatMap((claim) => claim.expectation.changedInputs ?? []),
    ),
  ].filter((input) => !changedTests.includes(input))
  const changedExpectations = ids('EXPECTATION_CHANGED')
  const failingBefore = ids('FAILING_ON_BOTH')
  const comments = commentsToApprove(waiting, signals)
  return [
    changedTests.length &&
      `approve the edited ${counted(changedTests.length, 'test')} ${listed(changedTests)}`,
    ids('POLICY_CHANGED').length && 'approve the change to the policy',
    changedExpectations.length &&
      `approve the changed ${counted(changedExpectations.length, 'expectation')} of ${listed(changedExpectations)}`,
    inputs.length &&
      `approve the changed check ${counted(inputs.length, 'input')} ${listed(inputs)}`,
    ...waiting
      .filter((claim) => claim.reason === 'EXPECTATION_MISSING')
      .map(
        (claim) =>
          `settle the missing expectation of \`${claim.id}\`: ${detailOf(claim) ?? 'the base registry has no check for it'}`,
      ),
    comments.length &&
      `approve the ignore ${counted(comments.length, 'comment')} at ${listed(comments)} by merging ${comments.length === 1 ? 'it' : 'them'} into the base`,
    failingBefore.length &&
      `accept that ${listed(failingBefore)} already failed before the change`,
    runGaps.includes('BASE_NOT_ON_REMOTE') &&
      "confirm the base, which isn't on its remote branch",
    uncovered.length &&
      `decide on the changed ${counted(uncovered.length, 'file')} no claim covers: ${listed(uncovered)}`,
  ].filter((phrase): phrase is string => Boolean(phrase))
}

const REASON_TEXT: Record<string, string> = {
  NEW_FAILURE: 'fails after the change and passed before it',
  UNSTABLE: 'passed on some runs and failed on others',
  NOT_RUN: 'has no result',
  NOT_COMPARABLE: 'fails, and the base has no result to compare it with',
  SUSPECTS_ON_CHANGED_LINES: 'found suspects on changed lines',
}

/** Reasons whose gap says more than their text: the error, or how many suspects. */
const WITH_DETAIL = new Set(['FAILED_TO_START', 'SUSPECTS_ON_CHANGED_LINES'])

const STATUS_TEXT: Partial<Record<ExecutionStatus, string>> = {
  'timed-out': "didn't finish within its time limit",
  'budget-exhausted': "didn't fit in the budget",
  cancelled: 'was stopped before it finished',
  'failed-to-start': "couldn't start",
  unavailable: "couldn't run",
}

/** Why one claim isn't shown to work, in words. */
function problemOf(claim: Claim) {
  const text =
    REASON_TEXT[claim.reason] ??
    STATUS_TEXT[claim.execution.status] ??
    (claim.baseline.comparison === 'NEW_FAILURE'
      ? 'fails after the change'
      : undefined)
  const detail = detailOf(claim)
  if (!text) return `\`${claim.id}\` isn't verified: ${detail ?? claim.reason}`
  return `\`${claim.id}\` ${text}${detail && WITH_DETAIL.has(claim.reason) ? `: ${detail}` : ''}`
}

/** Why the change isn't shown to work: new failures first, then run-level gaps, then the rest. */
function problems(claims: Claim[], { runGaps }: RunContext): string[] {
  const unshown = claims.filter((claim) => claim.waitingFor === 'evidence')
  const isNew = (claim: Claim) => claim.reason === 'NEW_FAILURE'
  return [
    ...unshown.filter(isNew).map(problemOf),
    ...runGaps.filter((gap) => waitingForCode(gap) === 'evidence'),
    ...unshown.filter((claim) => !isNew(claim)).map(problemOf),
  ]
}

/** What a verified change rests on: the behavior claims that cover it, or only the project checks. */
function verifiedHeadline(context: RunContext) {
  const scanOff = context.scanOff
    ? ' The approved policy turns the suspect scan off.'
    : ''
  return `${restsOn(context)}${scanOff}`
}

/** The claims or checks a verified change rests on, in one sentence. */
function restsOn({ files, signals }: RunContext) {
  const claims = [
    ...new Set(
      files
        .flatMap((file) => file.claims ?? [])
        .filter((claim) => claim.startsWith('behavior/')),
    ),
  ].sort()
  const byClaims = `${counted(claims.length, 'claim')} ${listed(claims)}`
  const onlyExisting =
    signals.find((signal) => signal.code === 'ONLY_EXISTING_TESTS')?.paths ?? []
  if (onlyExisting.length)
    return claims.length
      ? `Verified by ${byClaims}, and ${listed(onlyExisting)} by the project's existing tests only.`
      : `Verified by the project's existing tests only: nothing new checks ${listed(onlyExisting)}.`
  if (claims.length) return `Verified by ${byClaims}.`
  if (files.some((file) => file.checkedBy === 'project-checks'))
    return signals.some((signal) => signal.code === 'TEST_FILE_ADDED')
      ? 'Verified by the project checks, with the tests the change adds.'
      : 'Verified by the project checks.'
  return files.length
    ? 'Verified: the policy ignores every changed file.'
    : 'Verified: nothing changed since the base.'
}

/** The run's outcome in one sentence an agent can repeat. */
function headlineOf(
  claims: Claim[],
  context: RunContext,
  waitingFor?: WaitingFor,
) {
  if (!waitingFor) return verifiedHeadline(context)
  if (waitingFor === 'person')
    return `Not done yet: waiting for a person to ${decisions(claims, context).join('; ')}. Everything else passed.`
  const [first = 'the run has no claims', ...rest] = problems(claims, context)
  return `Not shown to work: ${first}${rest.length ? ` (and ${rest.length} more ${counted(rest.length, 'problem')})` : ''}.`
}

/** What a policy run as a whole comes to: the verdict, its reasons, and the sentence that leads them. */
export function runOutcome(claims: Claim[], context: RunContext) {
  const facts = { claims, ...context }
  const { verdict, exitCode } = decideRun(facts)
  const waitingFor = runWaitingFor(facts)
  return {
    verdict,
    exitCode,
    reasons: reasonsOf(claims, context),
    headline: headlineOf(claims, context, waitingFor),
    ...(waitingFor ? { waitingFor } : {}),
  }
}
