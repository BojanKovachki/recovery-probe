import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { runCommand, type CommandResult } from '../process.mjs'
import { bothSides } from './base-reuse.mjs'
import { trackedFilesChanged } from './checkout.mjs'
import { projectCriteria, sha256 } from './criteria.mjs'
import { shownIn } from './plan-claims.mjs'
import type { ProjectCheck } from './policy.mjs'
import {
  changeOf,
  criteriaChangeOf,
  projectStatement,
  type PolicyContext,
} from './policy-claims.mjs'
import { decidePolicyClaim, type ExecutionStatus } from './rules.mjs'
import { namesOrigin } from './setup-cache.mjs'
import { stopIfAborted } from './side.mjs'
import { policyEnv, setUpAgain, sideSetup, type Side } from './side-setup.mjs'
import type { Claim, ClaimAttempt } from './types.mjs'

export interface ProjectAttempt {
  n: number
  result: CommandResult
  durationMs: number
  /** The full log, every byte the command printed. */
  log: string
}

export interface ProjectSide {
  status: ExecutionStatus
  attempts: ProjectAttempt[]
  /** A command changed tracked files; they were put back before the next one. */
  modifiedTracked: boolean
  gap?: string
  /** The attempts that ran with a reused install before a fresh one replaced it, and why. */
  reusedSetup?: { attempts: ProjectAttempt[]; gap: string }
}

/** What an attempt's record says about how it ran, besides its result. */
type Marks = Pick<ClaimAttempt, 'afterFreshSetup'>

const statusOf = (attempts: ProjectAttempt[]): ExecutionStatus => {
  const stopped = attempts.find(({ result }) => result.timedOut || result.error)
  if (!stopped) return 'completed'
  return stopped.result.timedOut ? 'timed-out' : 'failed-to-start'
}

/** One attempt of a project check, with its full log, recorded as it ends. */
async function attemptIn(
  context: PolicyContext,
  check: ProjectCheck,
  where: { checkout: string; folder: string; side: Side; marks: Marks },
  n: number,
): Promise<ProjectAttempt> {
  const file = join(where.folder, `attempt-${n}.log`)
  const started = performance.now()
  const result = await runCommand(
    check.command,
    where.checkout,
    check.timeoutMs,
    {
      env: policyEnv(context.policy.env),
      log: file,
    },
  )
  await context.log.attempt(`project/${check.id}`, {
    side: where.side,
    n,
    exitCode: result.code,
    ...(result.timedOut ? { stopped: 'timed-out' as const } : {}),
    log: shownIn(context.directory, file),
    ...where.marks,
  })
  return {
    n,
    result,
    durationMs: Math.round(performance.now() - started),
    log: file,
  }
}

const setupFailed = (failure: string): ProjectSide => ({
  status: 'failed-to-start',
  attempts: [],
  modifiedTracked: false,
  gap: `SETUP_FAILED: ${failure}`,
})

/** Runs a project check `attempts` times in `side`'s checkout, each under its own timeout. */
async function attemptsOn(
  context: PolicyContext,
  check: ProjectCheck,
  where: { side: Side; folder: string },
  marks: Marks = {},
): Promise<ProjectSide> {
  const { budget, options } = context
  const checkout = (await context.checkouts())[where.side]
  await mkdir(where.folder, { recursive: true, mode: 0o700 })
  const attempts: ProjectAttempt[] = []
  let modifiedTracked = false
  for (let n = 1; n <= check.attempts; n++) {
    stopIfAborted('after', options.signal)
    if (!budget.fits(check.timeoutMs))
      return {
        status: 'budget-exhausted',
        attempts,
        modifiedTracked,
        gap: 'BUDGET_EXHAUSTED: the rest of the attempts would not fit in the budget',
      }
    const attempt = await attemptIn(
      context,
      check,
      { checkout, ...where, marks },
      n,
    )
    attempts.push(attempt)
    modifiedTracked = (await trackedFilesChanged(checkout)) || modifiedTracked
  }
  return { status: statusOf(attempts), attempts, modifiedTracked }
}

/**
 * Runs a project check on one side. When it fails with a reused install and its output names
 * the folder that install was made in, such as an absolute path baked into a package, the side
 * gets a fresh install and the check runs again; both sets of attempts are kept.
 */
export async function runProjectSide(
  context: PolicyContext,
  check: ProjectCheck,
  side: Side,
): Promise<ProjectSide> {
  const setup = await sideSetup(context, side)
  if (setup.failure) return setupFailed(setup.failure)
  const folder = join(context.directory, 'policy', side, 'project', check.id)
  const result = await attemptsOn(context, check, { side, folder })
  const origin = setup.reused?.origin
  const namedOrigin = result.attempts.some(
    ({ result: run }) =>
      run.code !== 0 &&
      origin !== undefined &&
      namesOrigin(`${run.output}\n${run.error ?? ''}`, origin),
  )
  if (!namedOrigin) return result
  const reason = `${check.id} failed with the reused install and named the folder it was made in`
  const again = await setUpAgain(context, side, setup, reason)
  const reusedSetup = {
    attempts: result.attempts,
    gap: `SETUP_REUSE_RETRIED: ${reason}, so the side was set up fresh and the check ran again`,
  }
  if (again.failure) return { ...setupFailed(again.failure), reusedSetup }
  const retried = await attemptsOn(
    context,
    check,
    { side, folder: join(folder, 'after-fresh-setup') },
    { afterFreshSetup: true },
  )
  return { ...retried, reusedSetup }
}

const passed = (side: ProjectSide) =>
  side.status === 'completed' && side.attempts.every((a) => a.result.code === 0)

/** Section 6's table: a command-level comparison of the two sides. */
export function compareProject(base: ProjectSide, candidate: ProjectSide) {
  if (candidate.status !== 'completed' || base.status !== 'completed')
    return 'NOT_COMPARABLE'
  if (passed(base)) return passed(candidate) ? 'STILL_PASSING' : 'NEW_FAILURE'
  return passed(candidate) ? 'RESOLVED_FAILURE' : 'FAILING_ON_BOTH'
}

/** Each attempt's full log, relative to the run folder, with its hash. */
const logFiles = async (directory: string, attempts: ProjectAttempt[]) =>
  Promise.all(
    attempts.map(async ({ log }) => ({
      path: shownIn(directory, log),
      sha256: sha256(await readFile(log)),
    })),
  )

const COMMAND_LEVEL =
  'COMMAND_LEVEL: only the exit code counts; no per-test results were collected, so a new failure can hide among existing ones'

const sideGaps = (base: ProjectSide, candidate: ProjectSide) => [
  ...(candidate.modifiedTracked
    ? ['CHECK_MODIFIED_TRACKED_FILES: the command changed tracked files']
    : []),
  ...(candidate.reusedSetup ? [candidate.reusedSetup.gap] : []),
  ...(candidate.gap ? [candidate.gap] : []),
  ...(base.reusedSetup ? [`BASE: ${base.reusedSetup.gap}`] : []),
  ...(base.gap ? [`BASE: ${base.gap}`] : []),
  ...(base.status === 'completed' ? [] : [`BASE: ${base.status}`]),
  ...(base.modifiedTracked
    ? ['BASE: CHECK_MODIFIED_TRACKED_FILES: the command changed tracked files']
    : []),
]

/** Records a reused base side's attempts in this run, marked with the run they came from. */
async function logReused(
  context: PolicyContext,
  id: string,
  base: ProjectSide,
  from: string,
) {
  for (const { n, result, log } of base.attempts)
    await context.log.attempt(id, {
      side: 'base',
      n,
      exitCode: result.code,
      ...(result.timedOut ? { stopped: 'timed-out' as const } : {}),
      log: shownIn(context.directory, log),
      reusedFrom: from,
    })
}

/** The check on both sides, with the base reused from an earlier run while the candidate passes. */
const projectSides = (
  context: PolicyContext,
  check: ProjectCheck,
  id: string,
) =>
  bothSides(
    context.baseSession,
    {
      id,
      folder: join(context.directory, 'policy', 'base', 'project', check.id),
    },
    {
      run: (side) => runProjectSide(context, check, side),
      passed,
      logReused: (side, from) => logReused(context, id, side, from),
    },
  )

/**
 * A project check, run with the approved command on both sides. It's judged by section 6's
 * table, even when the candidate changed its inputs, so the result against the approved
 * version still shows.
 */
export async function projectClaim(
  context: PolicyContext,
  check: ProjectCheck,
): Promise<Claim> {
  const id = `project/${check.id}`
  const criteria = await projectCriteria(context.sides, check, context.tests)
  const { base, candidate, reuse } = await projectSides(context, check, id)
  const comparison = compareProject(base, candidate)
  const change = changeOf(context, criteria.change)
  return {
    id,
    kind: 'project-check',
    statement: projectStatement(check),
    expectation: criteria.expectation,
    ...decidePolicyClaim({
      expectation: change,
      // The command reads its inputs and tests from each side's checkout, so changed ones ran.
      approvedCriteriaRan: criteria.change === 'present',
      attempts: candidate.attempts.map(({ result }) => {
        const completed = !result.timedOut && !result.error
        return { completed, failed: completed && result.code !== 0 }
      }),
      execution: candidate.status,
      incomplete: candidate.modifiedTracked
        ? ['CHECK_MODIFIED_TRACKED_FILES']
        : [],
      failure: ['NEW_FAILURE', 'FAILING_ON_BOTH'].includes(comparison)
        ? comparison
        : 'NOT_COMPARABLE',
    }),
    ...criteriaChangeOf(change),
    execution: {
      status: candidate.status,
      attempts: context.log.attemptsOf(id),
    },
    baseline: { status: base.status, comparison, ...reuse },
    evidence: await logFiles(context.directory, [
      ...(base.reusedSetup?.attempts ?? []),
      ...base.attempts,
      ...(candidate.reusedSetup?.attempts ?? []),
      ...candidate.attempts,
    ]),
    gaps: [...sideGaps(base, candidate), COMMAND_LEVEL],
  }
}
