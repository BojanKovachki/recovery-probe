import { cp, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { executionEnvironment } from '../process.mjs'
import { sha256, type Sides } from './criteria.mjs'
import { lockfilesAt } from './environment.mjs'
import type { ExecutionStatus } from './rules.mjs'
import type { PolicyIdentity } from './types.mjs'

type Side = 'base' | 'candidate'

/** How a claim's base side was decided: reused from an earlier run, or run again. */
export interface BaseReuse {
  /** The earlier run in this process whose base result this is, kept while the candidate passes. */
  reusedFrom?: { run: string; at: string }
  /** The candidate didn't pass, so the base ran again before the claim was classified. */
  rerun?: true
}

/** The claims whose base was reused or run again, for summary.json. */
export interface BaseResults {
  reused: string[]
  rerun: string[]
}

/** What reusing a base result in this run needs to know about it. */
export interface BaseSession {
  /** Equal only for the same folder, repository, base commit, approved policy and environment. */
  fingerprint: string
  directory: string
  run: string
  results: BaseResults
}

interface Kept {
  run: string
  at: string
  /** The copy of the base side's files, kept outside the run folder each verification clears. */
  copy: string
  result: unknown
}

/** Base results from earlier verifications in this process, such as one MCP session. */
const kept = new Map<string, Kept>()
const cleared = new Set<string>()

/**
 * The fingerprint a base result is kept under: the run folder, the repository, the base commit,
 * the approved policy, and what commands run with: Node, the platform, every variable they get,
 * by its value's hash, and the base's lockfiles.
 */
export async function baseFingerprint(
  directory: string,
  sides: Sides,
  identity: PolicyIdentity | undefined,
  env: Record<string, string>,
) {
  const lockfiles = await lockfilesAt(sides, 'base')
  const variables = Object.entries({ ...executionEnvironment(), ...env })
    .map(([name, value]) => [name, sha256(value ?? '')])
    .sort(([a], [b]) => (a < b ? -1 : 1))
  return sha256(
    JSON.stringify({
      directory,
      root: sides.root,
      base: sides.base,
      policy: identity && { path: identity.path, sha256: identity.sha256 },
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      variables,
      lockfiles,
    }),
  )
}

/** Where a claim's base files are kept: under the verify folder, outside the run folder. */
const copyOf = (session: BaseSession, folder: string) =>
  join(
    session.directory,
    'base-results',
    session.fingerprint.slice(0, 16),
    relative(join(session.directory, 'policy', 'base'), folder),
  )

/** Clears what an earlier process kept in this folder: only this process's results count. */
async function clearEarlier(directory: string) {
  if (cleared.has(directory)) return
  cleared.add(directory)
  await rm(join(directory, 'base-results'), { recursive: true, force: true })
}

/** Keeps a completed base result, with a copy of its files, for later runs in this process. */
async function keep<T extends { status: ExecutionStatus }>(
  session: BaseSession,
  claim: { id: string; folder: string },
  base: T,
) {
  const key = `${session.fingerprint}\0${claim.id}`
  kept.delete(key)
  if (base.status !== 'completed') return base
  const copy = copyOf(session, claim.folder)
  await rm(copy, { recursive: true, force: true })
  await cp(claim.folder, copy, { recursive: true })
  kept.set(key, {
    run: session.run,
    at: new Date().toISOString(),
    copy,
    result: base,
  })
  return base
}

/**
 * Runs a claim on both sides, reusing the base's result from an earlier run in this process
 * while the candidate passes. A candidate that doesn't pass gets a fresh base run before it's
 * classified, so a failure is always compared with a base sampled under the same conditions.
 */
export async function bothSides<T extends { status: ExecutionStatus }>(
  session: BaseSession,
  claim: { id: string; folder: string },
  sides: {
    run: (side: Side) => Promise<T>
    passed: (candidate: T) => boolean | Promise<boolean>
    /** Records the reused base's attempts in this run, marked with the run they came from. */
    logReused: (base: T, from: string) => Promise<void>
  },
): Promise<{ base: T; candidate: T; reuse?: BaseReuse }> {
  await clearEarlier(session.directory)
  const earlier = kept.get(`${session.fingerprint}\0${claim.id}`)
  if (!earlier) {
    const base = await keep(session, claim, await sides.run('base'))
    return { base, candidate: await sides.run('candidate') }
  }
  const candidate = await sides.run('candidate')
  if (await sides.passed(candidate)) {
    await rm(claim.folder, { recursive: true, force: true })
    await cp(earlier.copy, claim.folder, { recursive: true })
    const base = earlier.result as T
    await sides.logReused(base, earlier.run)
    session.results.reused.push(claim.id)
    const reusedFrom = { run: earlier.run, at: earlier.at }
    return { base, candidate, reuse: { reusedFrom } }
  }
  const base = await keep(session, claim, await sides.run('base'))
  session.results.rerun.push(claim.id)
  return { base, candidate, reuse: { rerun: true } }
}
