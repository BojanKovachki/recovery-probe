import { executionEnvironment } from '../process.mjs'
import { sha256, type Sides } from './criteria.mjs'
import { blobAt } from './git.mjs'
import type { SetupRecord, SideSetup } from './setup-cache.mjs'
import { policyEnv, type Side } from './side-setup.mjs'

const LOCKFILES = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
]

/** The lockfiles committed on one side, with their hashes. */
export async function lockfilesAt(sides: Sides, side: Side) {
  const lockfiles: Record<string, string> = {}
  for (const path of LOCKFILES) {
    const bytes = await blobAt(sides.root, sides[side], path)
    if (bytes) lockfiles[path] = sha256(bytes)
  }
  return lockfiles
}

/**
 * The fingerprint commands ran with, each side's lockfiles (a difference is part of the change),
 * and how each side's setup ran.
 */
export async function environmentOf(
  sides: Sides,
  names: string[],
  setups: Map<Side, Promise<SideSetup>>,
) {
  const lockfiles = {
    base: await lockfilesAt(sides, 'base'),
    candidate: await lockfilesAt(sides, 'candidate'),
  }
  const setup: Partial<Record<Side, SetupRecord>> = {}
  for (const [side, pending] of setups) {
    const { record } = await pending.catch((): SideSetup => ({}))
    if (record) setup[side] = record
  }
  return {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    envNames: [
      ...Object.keys(executionEnvironment()),
      ...Object.keys(policyEnv(names)),
    ].sort(),
    lockfiles,
    ...(Object.keys(setup).length ? { setup } : {}),
  }
}
