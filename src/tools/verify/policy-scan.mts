import type { ChangedLineIgnore } from '../suspects/scan.mjs'
import type { Suspect } from '../suspects/source.mjs'
import { pendingSuspectClaim } from './plan-claims.mjs'
import { decidePolicyClaim } from './rules.mjs'
import { ignoreCommentSignal, type ChangedLineScan } from './summary.mjs'
import type { Claim, Expectation, ReviewSignal } from './types.mjs'

const POLICY_NOTE =
  "In policy mode, an ignore comment the change adds hides nothing until it's merged into the base."

const at = ({ file, ignore }: ChangedLineIgnore) => `${file}:${ignore.line}`

/** The claim when the approved policy turns the scan off: reported, and not counted. */
const turnedOff = (base: string, expectation: Expectation): Claim => ({
  ...pendingSuspectClaim(base, expectation),
  outcome: 'NOT_VERIFIED',
  reason: 'TURNED_OFF_BY_POLICY',
  execution: { status: 'skipped', attempts: [] },
  baseline: { status: 'not-applicable' },
  evidence: [],
  gaps: [
    'TURNED_OFF_BY_POLICY: the approved policy sets suspectScan to false, so no changed line was scanned',
  ],
})

/** Why each unproven suspect or ignore comment keeps the scan from verifying. */
function gapsOf(
  unproven: Suspect[],
  reasonless: ChangedLineIgnore[],
  awaiting: ChangedLineIgnore[],
) {
  return [
    ...(unproven.length
      ? [`SUSPECTS_ON_CHANGED_LINES: ${unproven.length} to prove or dismiss`]
      : []),
    ...reasonless.map(
      (suspect) =>
        `IGNORE_COMMENT_WITHOUT_REASON: ${at(suspect)}: a comment hides a suspect only with a reason, as in // recovery-probe-ignore: <reason>`,
    ),
    ...awaiting.map(
      (suspect) =>
        `IGNORE_COMMENT_ADDED: ${at(suspect)} (${suspect.ignore.reason}): it hides its suspect once it's merged into the base`,
    ),
  ]
}

/**
 * The scan of the changed lines in policy mode, where ignore comments are criteria. A comment
 * the change added, or one without a reason, hides nothing: the suspect still counts. A suspect
 * whose only cover is a new comment with a reason waits for a person to merge the comment.
 * Without a scan, the policy turned it off.
 */
export function policyScan(
  base: string,
  scan: ChangedLineScan | undefined,
  expectation: Expectation,
): { claim: Claim; suspects: Suspect[]; signals: ReviewSignal[] } {
  if (!scan)
    return { claim: turnedOff(base, expectation), suspects: [], signals: [] }
  const reasonless = scan.ignored.filter(({ ignore }) => !ignore.reason)
  const awaiting = scan.ignored.filter(
    ({ ignore }) => ignore.reason && ignore.addedByChange,
  )
  const unproven = [...scan.suspects, ...reasonless]
  const ran = scan.error === undefined
  const execution = ran ? 'completed' : 'failed-to-start'
  const claim: Claim = {
    ...pendingSuspectClaim(base, expectation),
    ...decidePolicyClaim({
      expectation: 'present',
      attempts: ran ? [{ completed: true, failed: false }] : [],
      execution,
      incomplete: [
        ...(unproven.length ? ['SUSPECTS_ON_CHANGED_LINES'] : []),
        ...(awaiting.length ? ['IGNORE_COMMENT_ADDED'] : []),
      ],
      failure: 'NOT_COMPARABLE',
    }),
    execution: {
      status: execution,
      attempts: ran ? [{ side: 'candidate', n: 1 }] : [],
    },
    baseline: { status: 'not-applicable' },
    evidence: [],
    gaps: ran
      ? gapsOf(unproven, reasonless, awaiting)
      : [
          `FAILED_TO_START: ${scan.error}. To verify without the scan, set "suspectScan": false in the policy and merge it into the base.`,
        ],
  }
  return {
    claim,
    suspects: [...unproven, ...awaiting],
    signals: ignoreCommentSignal(scan.ignored, POLICY_NOTE),
  }
}
