import { randomUUID } from 'node:crypto'
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import {
  copyEntries,
  createdPaths,
  makeLinks,
  posix,
  removeAll,
  snapshot,
  type Entry,
} from './install-tree.mjs'
import { reusePlan, type ReusePlan, type SetupKey } from './setup-key.mjs'

/** How one side's setup ran. */
export interface SetupRecord {
  /** `fresh`: the policy's setup ran; `reused`: a copy of an earlier setup's install was restored instead. */
  mode: 'fresh' | 'reused'
  /** The whole setup: the copy, or the install and saving it. */
  durationMs: number
  /** The hash of `keyInputs`: an install is reused only under the same key. */
  key?: string
  keyInputs?: SetupKey
  /** Why this setup can't be reused, when it can't. */
  notReusable?: string
  /** What happened in the cache, such as the install saved or a damaged entry discarded. */
  cache?: string[]
  /** Why a reused install was replaced by a fresh one. */
  retried?: string
}

/** A side's setup: why it failed, if it did, its record, and where a reused install was made. */
export interface SideSetup {
  failure?: string
  /** None when the policy has no setup. */
  record?: SetupRecord
  reused?: { origin: string; refuse(reason: string): Promise<void> }
}

/** How many installs the cache keeps, the most recently used ones. */
const KEPT = 3
const DAY_MS = 24 * 60 * 60 * 1000

const messageOf = (error: unknown) => (error as Error).message

/** The folder installs are kept in when the caller names none: in the temporary folder. */
export const defaultSetupCache = async () =>
  join(await realpath(tmpdir()), 'recovery-probe-setup-cache')

/** Errors Windows gives while something, such as a virus scanner, briefly holds a file open. */
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_ATTEMPTS = 10

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

/** Renames `from` to `to`, waiting out a briefly held file; false when `to` already exists. */
export async function renameInto(from: string, to: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to)
      return true
    } catch (error) {
      if (await exists(to)) return false
      const { code } = error as NodeJS.ErrnoException
      if (!TRANSIENT.has(code ?? '') || attempt === RENAME_ATTEMPTS) throw error
      await new Promise((done) => setTimeout(done, 100 * attempt))
    }
  }
}

/** Removes a cache entry: renamed first, so no run copies from it while it goes. */
async function discard(cache: string, id: string) {
  const trash = join(cache, `.removing-${randomUUID()}`)
  try {
    await renameInto(join(cache, id), trash)
  } catch {
    return
  }
  await rm(trash, { recursive: true, force: true, maxRetries: 5 }).catch(
    () => {},
  )
}

/** Records when an entry was last used, in the file rather than its time, which filesystems keep differently. */
const markUsed = (entry: string) =>
  writeFile(join(entry, 'used'), String(Date.now()))

/** Keeps the KEPT most recently used entries, and clears what interrupted runs left behind. */
async function evict(cache: string) {
  const folders = (await readdir(cache, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory(),
  )
  const lastUse = async (name: string) =>
    Number(await readFile(join(cache, name, 'used'), 'utf8').catch(() => 0))
  const entries = await Promise.all(
    folders
      .filter(({ name }) => !name.startsWith('.'))
      .map(async ({ name }) => ({ name, used: await lastUse(name) })),
  )
  for (const { name } of entries.sort((a, b) => b.used - a.used).slice(KEPT))
    await discard(cache, name)
  for (const { name } of folders.filter(({ name }) => name.startsWith('.'))) {
    const changed = (await stat(join(cache, name)).catch(() => undefined))
      ?.mtimeMs
    if (changed !== undefined && Date.now() - changed > DAY_MS)
      await rm(join(cache, name), { recursive: true, force: true }).catch(
        () => {},
      )
  }
}

/**
 * Saves the install setup made in `checkout`, before anything else ran there. The entry is
 * written under a temporary name and renamed into place, so it's either complete or absent.
 */
async function save(cache: string, plan: ReusePlan, checkout: string) {
  const paths = await createdPaths(checkout)
  const entries = await snapshot(checkout, paths)
  await mkdir(cache, { recursive: true })
  const temporary = join(cache, `.saving-${randomUUID()}`)
  try {
    await copyEntries(entries, checkout, join(temporary, 'tree'))
    const copied = await snapshot(join(temporary, 'tree'), paths)
    const files = entries.filter(([, type]) => type !== 'link')
    if (!isDeepStrictEqual(copied, files))
      throw new Error('the copy differs from the install')
    const saved = { key: plan.key, origin: checkout, savedAt: new Date() }
    await writeFile(
      join(temporary, 'manifest.json'),
      JSON.stringify({ paths, entries }),
    )
    await writeFile(join(temporary, 'key.json'), JSON.stringify(saved, null, 2))
    await markUsed(temporary)
    if (!(await renameInto(temporary, join(cache, plan.id))))
      return 'another run saved the same install first'
    await evict(cache)
    return 'saved'
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 })
  }
}

/** Restores a saved install into `checkout`: where it was made, or why there was none to use. */
async function restore(
  cache: string,
  plan: ReusePlan,
  checkout: string,
): Promise<{ origin: string } | { note?: string }> {
  const entry = join(cache, plan.id)
  const saved = await readFile(join(entry, 'key.json'), 'utf8').catch(
    () => undefined,
  )
  if (saved === undefined) return {}
  let paths: string[] = []
  try {
    const { key, origin } = JSON.parse(saved) as {
      key: SetupKey
      origin: string
    }
    if (!isDeepStrictEqual(key, plan.key))
      throw new Error('its key differs from this one')
    const manifest = JSON.parse(
      await readFile(join(entry, 'manifest.json'), 'utf8'),
    )
    paths = manifest.paths
    const entries: Entry[] = manifest.entries
    await copyEntries(entries, join(entry, 'tree'), checkout)
    await makeLinks(entries, checkout)
    if (!isDeepStrictEqual(await snapshot(checkout, paths), entries))
      throw new Error("the restored copy doesn't match its manifest")
    await markUsed(entry)
    return { origin }
  } catch (error) {
    await removeAll(
      checkout,
      paths.length ? paths : await createdPaths(checkout),
    )
    await discard(cache, plan.id)
    return { note: `discarded a cached install: ${messageOf(error)}` }
  }
}

const refusalFile = (cache: string, id: string) => join(cache, `${id}.no-reuse`)

interface SetupInputs {
  setup: string[][]
  env: Record<string, string>
  /** False: always install fresh. */
  cache: string | false
  commit: { root: string; treeish: string }
}

/** The side's reuse plan, or why its setup can't be reused. */
async function planFor(
  { setup, env, cache, commit }: SetupInputs,
  checkout: string,
): Promise<(ReusePlan & { cache: string }) | { notReusable: string }> {
  if (cache === false) return { notReusable: 'reusing setup is turned off' }
  try {
    const plan = await reusePlan(setup, env, commit, checkout)
    if ('notReusable' in plan) return plan
    const refused = await readFile(refusalFile(cache, plan.id), 'utf8').catch(
      () => undefined,
    )
    if (refused !== undefined)
      return {
        notReusable: `an earlier run stopped reusing this install: ${refused}`,
      }
    return { ...plan, cache }
  } catch (error) {
    return {
      notReusable: `couldn't work out what the install depends on: ${messageOf(error)}`,
    }
  }
}

/**
 * Sets up `checkout` by restoring a saved install when one with the same key exists, else by
 * `install`, saving its result for later runs. A reused install is used only if its restored copy
 * matches its manifest; anything else means a fresh install.
 */
export async function setUpSide(
  inputs: SetupInputs,
  checkout: string,
  install: () => Promise<string | undefined>,
): Promise<SideSetup> {
  const started = performance.now()
  const durationMs = () => Math.round(performance.now() - started)
  const plan = await planFor(inputs, checkout)
  if ('notReusable' in plan) {
    const failure = await install()
    const { notReusable } = plan
    return {
      failure,
      record: { mode: 'fresh', durationMs: durationMs(), notReusable },
    }
  }
  const { cache, id } = plan
  const keyed = { key: id, keyInputs: plan.key }
  const restored = await restore(cache, plan, checkout)
  if ('origin' in restored)
    return {
      record: { mode: 'reused', durationMs: durationMs(), ...keyed },
      reused: {
        origin: restored.origin,
        refuse: (reason) => writeFile(refusalFile(cache, id), reason),
      },
    }
  const notes = 'note' in restored && restored.note ? [restored.note] : []
  const failure = await install()
  if (!failure)
    notes.push(
      await save(cache, plan, checkout).catch(
        (error) => `not saved: ${messageOf(error)}`,
      ),
    )
  return {
    failure,
    record: {
      mode: 'fresh',
      durationMs: durationMs(),
      ...keyed,
      ...(notes.length ? { cache: notes } : {}),
    },
  }
}

/** Whether a failed attempt's output names the folder a reused install was made in. */
export function namesOrigin(output: string, origin: string) {
  const forms = [origin, posix(origin)]
  const text = process.platform === 'win32' ? output.toLowerCase() : output
  return forms.some((form) =>
    text.includes(process.platform === 'win32' ? form.toLowerCase() : form),
  )
}
