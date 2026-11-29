import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { runCommand } from '../process.mjs'
import { trackedFilesChanged } from './checkout.mjs'
import { removeInstall } from './install-tree.mjs'
import type { PolicyContext } from './policy-claims.mjs'
import { setUpSide, type SetupRecord, type SideSetup } from './setup-cache.mjs'

export type Side = 'base' | 'candidate'

/** The variables the policy names, with the values verify itself was given. */
export const policyEnv = (names: string[]) =>
  Object.fromEntries(
    names.flatMap((name) =>
      process.env[name] === undefined ? [] : [[name, process.env[name]!]],
    ),
  )

const tail = (output: string) => output.trim().split('\n').slice(-3).join(' / ')

/** Runs the policy's setup commands in `checkout`; why they failed, if they did. */
async function runSetupCommands(
  context: PolicyContext,
  side: Side,
  checkout: string,
) {
  const { policy, budget, directory } = context
  const folder = join(directory, 'policy', side)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  for (const [i, command] of policy.setup.entries()) {
    const result = await runCommand(
      command,
      checkout,
      Math.max(1000, budget.workLeftMs()),
      { env: policyEnv(policy.env), log: join(folder, `setup-${i + 1}.log`) },
    )
    if (result.code !== 0)
      return `${command.join(' ')} ${result.timedOut ? 'timed out' : `exited with ${result.code}`}: ${tail(result.output)}`
    if (await trackedFilesChanged(checkout))
      return `${command.join(' ')} changed tracked files`
  }
  return undefined
}

/** The policy's setup in `side`'s checkout, or an earlier setup's install restored there. */
async function setUp(context: PolicyContext, side: Side): Promise<SideSetup> {
  const { policy, sides } = context
  const checkout = (await context.checkouts())[side]
  const install = () => runSetupCommands(context, side, checkout)
  if (!policy.setup.length) return { failure: await install() }
  return setUpSide(
    {
      setup: policy.setup,
      env: policyEnv(policy.env),
      cache: context.setupCache,
      copies: context.setupCopies,
      commit: { root: sides.root, treeish: sides[side] },
    },
    checkout,
    install,
  )
}

/** The policy's setup, run once per side before the first command or launch there. */
export function sideSetup(context: PolicyContext, side: Side) {
  let setup = context.setups.get(side)
  if (!setup) {
    setup = setUp(context, side)
    context.setups.set(side, setup)
  }
  return setup
}

/** Why the side's setup failed, if it did. */
export const setupOnce = async (context: PolicyContext, side: Side) =>
  (await sideSetup(context, side)).failure

/** Replaces the side's reused install with a fresh one, for every later command there. */
export function setUpAgain(
  context: PolicyContext,
  side: Side,
  reused: SideSetup,
  reason: string,
) {
  const setup = (async (): Promise<SideSetup> => {
    const started = performance.now()
    await reused.reused!.refuse(reason)
    const checkout = (await context.checkouts())[side]
    await removeInstall(checkout)
    const failure = await runSetupCommands(context, side, checkout)
    const record: SetupRecord = {
      ...reused.record!,
      mode: 'fresh',
      durationMs:
        reused.record!.durationMs + Math.round(performance.now() - started),
      retried: reason,
    }
    return { failure, record }
  })()
  context.setups.set(side, setup)
  return setup
}
