import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Suspect } from '../suspects/source.mjs'
import { scanForSuspects, type ChangedLineIgnore } from '../suspects/scan.mjs'
import type { CheckVerification } from './check.mjs'
import type { RunEnd, VerificationLog } from './record.mjs'
import type {
  Claim,
  FileCoverage,
  ReviewSignal,
  VerificationRecord,
} from './types.mjs'

/** The fields verify has always reported; claims and the rest of the record come after them. */
export interface VerificationFields {
  verdict: 'VERIFIED' | 'NOT_VERIFIED'
  /** 0: verified; 1: a new defect; 2: anything else that keeps it from being verified. */
  exitCode: 0 | 1 | 2
  reasons: string[]
  checks: CheckVerification[]
  suspects: Suspect[]
  directory: string
  markdown: string
}

export type Verification = VerificationFields & VerificationRecord

/** The suspects on lines changed since a base, those an ignore comment dismisses, or why the scan didn't run. */
export interface ChangedLineScan {
  suspects: Suspect[]
  ignored: ChangedLineIgnore[]
  error?: string
}

/** The suspects on lines changed since `base`, or why the scan didn't run. */
export async function scanChangedLines(base: string): Promise<ChangedLineScan> {
  try {
    const { suspects, ignored = [] } = await scanForSuspects({
      changedSince: base,
      changedLinesOnly: true,
    })
    return { suspects, ignored }
  } catch (error) {
    return { suspects: [], ignored: [], error: (error as Error).message }
  }
}

/** The ignore comments the change added or edited, or put above a flagged line it added, once each, with their reasons. */
export function ignoreCommentSignal(
  ignored: ChangedLineIgnore[],
  note?: string,
): ReviewSignal[] {
  const comments = new Map<string, NonNullable<ReviewSignal['comments']>[0]>()
  for (const { file, ignore } of ignored)
    if (ignore.addedByChange)
      comments.set(`${file}:${ignore.line}`, {
        file,
        line: ignore.line,
        ...(ignore.reason ? { reason: ignore.reason } : {}),
      })
  if (!comments.size) return []
  return [
    {
      code: 'IGNORE_COMMENT_ADDED',
      paths: [...comments.keys()],
      comments: [...comments.values()],
      ...(note ? { note } : {}),
    },
  ]
}

/** Why the scan keeps the change from being verified, if it does. */
export const scanReason = (scan: { suspects: Suspect[]; error?: string }) =>
  scan.error !== undefined
    ? `the suspect scan did not run: ${scan.error}`
    : scan.suspects.length
      ? `${scan.suspects.length} suspect(s) on changed lines: prove or dismiss each, and mark a reviewed line with // recovery-probe-ignore`
      : undefined

/** A claim's reason, with the change to its criteria when that didn't decide the outcome. */
export const reasonOf = (claim: Claim) =>
  claim.criteriaChange && claim.criteriaChange !== claim.reason
    ? `${claim.reason}, and ${claim.criteriaChange} needs approval on the base`
    : claim.reason

/** A review signal on one line: its code, its files or comments, and its note. */
export const signalText = ({ code, paths, note, comments }: ReviewSignal) => {
  const items = comments
    ? comments.map(
        ({ file, line, reason }) =>
          `${file}:${line} (${reason ?? 'no reason'})`,
      )
    : paths
  return `${code}: ${items.join(', ')}${note ? `. ${note}` : ''}`
}

const CHECKED_BY: Record<FileCoverage['checkedBy'], string> = {
  behavior: '',
  'project-checks': 'project checks only, ',
  ignore: 'left out by ignore',
  uncovered: 'no claim covers it',
}

/** How many changed files the pull request block lists; summary.json has them all. */
const FILES_LISTED = 20

/** Each changed file and what checked it, on its own line under the claims. */
function fileLines(files: FileCoverage[] = []) {
  if (!files.length) return []
  const more = files.length - FILES_LISTED
  return [
    '- Changed files:',
    ...files
      .slice(0, FILES_LISTED)
      .map(
        ({ path, checkedBy, claims = [] }) =>
          `  - \`${path}\`: ${CHECKED_BY[checkedBy]}${claims.map((claim) => `\`${claim}\``).join(', ')}`,
      ),
    ...(more > 0 ? [`  - and ${more} more, in summary.json`] : []),
  ]
}

/** The pull request block: a plan's checks, or a policy's claims, changed files and review signals. */
function markdownOf(
  result: Omit<VerificationFields, 'markdown'>,
  { claims, reviewSignals = [], headline, coverage }: Partial<RunEnd> = {},
): string {
  const lines = [
    `**Recovery Probe verify: ${result.verdict === 'VERIFIED' ? 'verified' : 'not verified'}**`,
    '',
    ...(headline ? [headline, ''] : []),
    ...(claims
      ? claims
          .filter((claim) => claim.kind !== 'suspect-scan')
          .map(
            (claim) =>
              `- \`${claim.id}\`: ${claim.outcome === 'VERIFIED' ? 'verified' : `${claim.outcome} (${reasonOf(claim)})`}`,
          )
      : result.checks.map(
          (check) =>
            `- \`${check.name}\`: ${check.verified ? check.comparison!.summary : check.reason}`,
        )),
    ...fileLines(coverage?.files),
    ...reviewSignals.map((signal) => `- Review signal ${signalText(signal)}`),
    result.suspects.length
      ? `- Suspects on changed lines: ${result.suspects.map((s) => `\`${s.file}:${s.line}\` ${s.pattern}`).join(', ')}`
      : '- No suspects on changed lines.',
  ]
  return `${lines.join('\n')}\n`
}

/** Writes summary.md and summary.json, the end of every verification, a stopped one included. */
export async function finishVerification(
  log: VerificationLog,
  fields: Omit<VerificationFields, 'markdown'>,
  end: RunEnd,
): Promise<Verification> {
  const markdown = markdownOf(fields, log.mode === 'policy' ? end : undefined)
  await writeFile(join(fields.directory, 'summary.md'), markdown, {
    mode: 0o600,
  })
  const record = await log.finish(fields, end)
  return { ...fields, markdown, ...record }
}

/**
 * Runs `work`. When it throws, a stop included, the summary still gets written, with the
 * claims decided so far and the rest NOT_RUN, before the error goes on.
 */
export async function summarizedEvenIfStopped<T>(
  log: VerificationLog,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work()
  } catch (error) {
    const fields = {
      verdict: 'NOT_VERIFIED' as const,
      exitCode: 2 as const,
      reasons: [(error as Error).message],
      checks: [],
      suspects: [],
      directory: log.directory,
    }
    const status = signal?.aborted ? 'cancelled' : 'failed'
    await finishVerification(log, fields, {
      status,
      claims: log.claims(),
      ...(log.mode === 'policy'
        ? {
            waitingFor: 'evidence' as const,
            headline: `Not shown to work: the verification ${status === 'cancelled' ? 'was stopped' : 'failed'} before it finished (${fields.reasons[0]}).`,
          }
        : {}),
    })
    throw error
  }
}
