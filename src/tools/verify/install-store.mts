import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  exists,
  inParallel,
  native,
  removeAll,
  renameInto,
  type Entry,
} from './install-tree.mjs'

/** How an install's files reach a checkout: hard links to the read-only store, or copies. */
export type FileMode = 'linked' | 'copied'

/** A file's content hash, by its path in the install. */
export type Hashes = Record<string, string>

/** The cache's folder of stored files, beside its entries. */
export const STORE = 'files'

/** Errors that mean files can't be hard-linked between the store and the checkout. */
const NO_LINKS = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP'])

/** A file already has as many links as the filesystem allows: 1023 on NTFS, where Node can't name the error. */
const tooManyLinks = (error: unknown) => {
  const { code } = error as NodeJS.ErrnoException
  return (
    code === 'EMLINK' || (process.platform === 'win32' && code === 'UNKNOWN')
  )
}

/** A file of the install, by its path in the install. */
interface InstalledFile {
  path: string
  size: number
  executable: boolean
}

/** Links share their file's mode, so the store keeps an executable file apart, with its execute bits. */
const nameOf = (hash: string, executable: boolean) =>
  executable ? `${hash}-x` : hash

const readOnly = (executable: boolean) => (executable ? 0o555 : 0o444)
const writable = (executable: boolean) => (executable ? 0o755 : 0o644)

/** Where the store keeps a file: once per content, under its hash. */
const storePath = (cache: string, hash: string, executable: boolean) =>
  join(cache, STORE, hash.slice(0, 2), nameOf(hash, executable))

const sha256Of = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

const filesOf = (entries: Entry[]): InstalledFile[] =>
  entries.flatMap((entry) =>
    entry[1] === 'file'
      ? [{ path: entry[0], size: entry[2], executable: entry[3] }]
      : [],
  )

const nonEmpty = (entries: Entry[]) =>
  filesOf(entries).filter(({ size }) => size > 0)

/** The content hash of every non-empty file among `entries`. */
export async function hashFiles(root: string, entries: Entry[]) {
  const files = nonEmpty(entries)
  const hashes = await inParallel(files, ({ path }) =>
    sha256Of(join(root, native(path))),
  )
  return Object.fromEntries(files.map(({ path }, i) => [path, hashes[i]]))
}

/** The names of the stored files an install's manifest refers to. */
export const storedNames = (entries: Entry[], hashes: Hashes) =>
  nonEmpty(entries).map(({ path, executable }) =>
    nameOf(hashes[path], executable),
  )

/** Checks that a stored file still has its bytes, and makes it read-only again; removes it if it changed. */
async function checkStored(stored: string, hash: string, executable: boolean) {
  if ((await sha256Of(stored)) !== hash) {
    await chmod(stored, 0o644).catch(() => {})
    await rm(stored, { force: true })
    throw new Error(`a stored file changed: ${hash}`)
  }
  await chmod(stored, readOnly(executable))
}

/**
 * Checks a stored file before a restore uses it, hashing it again only if its size differs or it
 * was written after `checkedAt`. Reading every file would make real-time antivirus scan each one
 * again once its last scan has dropped out of the antivirus's cache.
 */
async function checkPlaced(
  stored: string,
  { size, executable }: InstalledFile,
  { hash, checkedAt }: { hash: string; checkedAt: number },
) {
  const now = await stat(stored)
  if (now.size !== size || now.mtimeMs > checkedAt)
    return checkStored(stored, hash, executable)
  await chmod(stored, readOnly(executable))
}

/** Links `file` to the stored one, or, when it has all the links it can, copies it with its read-only mode. */
async function linkTo(stored: string, file: string) {
  try {
    await link(stored, file)
  } catch (error) {
    if (!tooManyLinks(error)) throw error
    await copyFile(stored, file)
  }
}

/** Gives the store the checkout's file, read-only, or links the checkout to the copy it has. */
async function linkIn(cache: string, file: string, hash: string, x: boolean) {
  const stored = storePath(cache, hash, x)
  await mkdir(dirname(stored), { recursive: true })
  try {
    await link(file, stored)
    await chmod(stored, readOnly(x))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    await checkStored(stored, hash, x)
    await unlink(file)
    await linkTo(stored, file)
  }
}

/**
 * Copies the checkout's file into the store, read-only, unless the store has it. A copy fills its
 * file gradually, so it's made under a name of its own and renamed into place whole, and a save
 * of the same content at the same time never reads half of it.
 */
async function copyIn(cache: string, file: string, hash: string, x: boolean) {
  const stored = storePath(cache, hash, x)
  await mkdir(dirname(stored), { recursive: true })
  if (await exists(stored)) return checkStored(stored, hash, x)
  const temporary = `${stored}.${randomUUID()}`
  try {
    await copyFile(file, temporary)
    await chmod(temporary, readOnly(x))
    if (!(await renameInto(temporary, stored)))
      await checkStored(stored, hash, x)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Places files linked unless copies are asked for; where links can't be made, clears and places copies. */
async function linkedOrCopied(
  copies: boolean,
  place: (mode: FileMode) => Promise<unknown>,
  clear: () => Promise<unknown>,
): Promise<FileMode> {
  if (!copies)
    try {
      await place('linked')
      return 'linked'
    } catch (error) {
      if (!NO_LINKS.has((error as NodeJS.ErrnoException).code ?? ''))
        throw error
      await clear()
    }
  await place('copied')
  return 'copied'
}

/**
 * Keeps the install's files in the store. Linked, they become the store's read-only files, so
 * the checkout they came from sees the same read-only files every restored one will. Where links
 * can't be made, or copies are asked for, the store keeps copies and the checkout keeps its own.
 */
export async function storeFiles(
  cache: string,
  checkout: string,
  {
    entries,
    hashes,
    copies,
  }: { entries: Entry[]; hashes: Hashes; copies: boolean },
): Promise<FileMode> {
  const place = (mode: FileMode) =>
    inParallel(filesOf(entries), async ({ path, size, executable }) => {
      const file = join(checkout, native(path))
      if (size > 0)
        await (mode === 'linked' ? linkIn : copyIn)(
          cache,
          file,
          hashes[path],
          executable,
        )
      else if (mode === 'linked') await chmod(file, readOnly(executable))
    })
  // A failed link leaves the checkout's own file where it was.
  return linkedOrCopied(copies, place, async () => {})
}

/**
 * Puts the install's files into `checkout` from the store, each checked first: read-only links,
 * or writable copies when they're asked for or links can't be made there.
 */
export async function placeFiles(
  cache: string,
  checkout: string,
  {
    paths,
    entries,
    hashes,
    checkedAt,
  }: { paths: string[]; entries: Entry[]; hashes: Hashes; checkedAt: number },
  copies: boolean,
): Promise<FileMode> {
  const place = async (mode: FileMode) => {
    for (const [path, type] of entries)
      if (type === 'dir')
        await mkdir(join(checkout, native(path)), { recursive: true })
    await inParallel(filesOf(entries), async (installed) => {
      const { path, size, executable } = installed
      const file = join(checkout, native(path))
      await mkdir(dirname(file), { recursive: true })
      if (size === 0) await writeFile(file, '')
      else {
        const hash = hashes[path]
        const stored = storePath(cache, hash, executable)
        await checkPlaced(stored, installed, { hash, checkedAt })
        if (mode === 'linked') return linkTo(stored, file)
        await copyFile(stored, file)
      }
      // A copy would keep the store's read-only mode, and an empty file has none of its own.
      await chmod(file, (mode === 'linked' ? readOnly : writable)(executable))
    })
  }
  return linkedOrCopied(copies, place, () => removeAll(checkout, paths))
}

/** Removes stored files no kept install refers to. */
export async function collectFiles(cache: string, kept: Set<string>) {
  const folders = await readdir(join(cache, STORE)).catch(() => [])
  for (const folder of folders)
    for (const name of await readdir(join(cache, STORE, folder)))
      if (!kept.has(name))
        await rm(join(cache, STORE, folder, name), { force: true }).catch(
          () => {},
        )
}
