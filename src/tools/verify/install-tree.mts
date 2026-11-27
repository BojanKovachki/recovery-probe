import { constants, type Dirent } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { git } from '../repair/workspace.mjs'

/** A folder, a file and its size, or a link and where inside the checkout it points. */
export type Entry =
  | [path: string, type: 'dir']
  | [path: string, type: 'file', size: number]
  | [path: string, type: 'link', target: string]

const COPIES_AT_ONCE = 8

export const posix = (path: string) => path.split(sep).join('/')
const native = (path: string) => path.split('/').join(sep)

/** Whether `path` is `root` or inside it; path.relative ignores case where Windows does. */
const isInside = (root: string, path: string) => {
  const rel = relative(root, path)
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/** The files and folders setup created in a clean checkout: everything Git doesn't track. */
export async function createdPaths(checkout: string) {
  const status = await git(checkout, [
    'status',
    '--porcelain=v1',
    '-z',
    '--ignored',
    '--untracked-files=normal',
  ])
  return status
    .split('\0')
    .flatMap((line) =>
      /^(\?\?|!!) /.test(line) ? [line.slice(3).replace(/\/$/, '')] : [],
    )
    .sort()
}

async function inParallel<T, R>(items: T[], work: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: COPIES_AT_ONCE }, async () => {
      while (next < items.length) {
        const i = next++
        results[i] = await work(items[i])
      }
    }),
  )
  return results
}

/** Where a link inside `root` points, relative to `root`; a link that leaves it can't be reused. */
async function linkTarget(root: string, link: string) {
  const target = resolve(dirname(link), await readlink(link))
  if (!isInside(root, target))
    throw new Error(`${posix(relative(root, link))} links outside the checkout`)
  const info = await stat(target).catch(() => undefined)
  if (process.platform === 'win32' && !info?.isDirectory())
    throw new Error(
      `${posix(relative(root, link))} is a file link, which needs privileges to make on Windows`,
    )
  return posix(relative(root, target))
}

/** Every folder, file and link under `paths` in `root`, in path order. */
export async function snapshot(
  root: string,
  paths: string[],
): Promise<Entry[]> {
  const entries: Entry[] = []
  const files: string[] = []
  const visit = async (path: string, entry: Dirent | undefined) => {
    const full = join(root, path)
    const info = entry ?? (await lstat(full))
    if (info.isSymbolicLink())
      entries.push([posix(path), 'link', await linkTarget(root, full)])
    else if (info.isDirectory()) {
      entries.push([posix(path), 'dir'])
      for (const child of await readdir(full, { withFileTypes: true }))
        await visit(join(path, child.name), child)
    } else if (info.isFile()) files.push(path)
    else throw new Error(`${posix(path)} isn't a file, folder or link`)
  }
  for (const path of paths) await visit(native(path), undefined)
  const sizes = await inParallel(
    files,
    async (path) => (await lstat(join(root, path))).size,
  )
  files.forEach((path, i) => entries.push([posix(path), 'file', sizes[i]]))
  return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

/** Copies the folders and files among `entries` from `from` to `to`, never sharing a file. */
export async function copyEntries(entries: Entry[], from: string, to: string) {
  for (const [path, type] of entries)
    if (type === 'dir') await mkdir(join(to, native(path)), { recursive: true })
  const files = entries.filter(([, type]) => type === 'file')
  for (const [path] of files)
    await mkdir(dirname(join(to, native(path))), { recursive: true })
  await inParallel(files, ([path]) =>
    copyFile(
      join(from, native(path)),
      join(to, native(path)),
      constants.COPYFILE_FICLONE,
    ),
  )
}

/** Makes the links among `entries` in `root`, each pointing to the same place inside `root`. */
export async function makeLinks(entries: Entry[], root: string) {
  for (const [path, type, target] of entries) {
    if (type !== 'link') continue
    const link = join(root, native(path))
    const to = join(root, native(target))
    await mkdir(dirname(link), { recursive: true })
    // A junction needs no privileges on Windows; elsewhere a relative link keeps working wherever the tree is.
    if (process.platform === 'win32') await symlink(to, link, 'junction')
    else await symlink(relative(dirname(link), to), link)
  }
}

/** Removes `paths` from `checkout`; a link goes, never what it points to. */
export const removeAll = (checkout: string, paths: string[]) =>
  Promise.all(
    paths.map((path) =>
      rm(join(checkout, native(path)), {
        recursive: true,
        force: true,
        maxRetries: 5,
      }),
    ),
  )

/** Removes what setup created in `checkout`, so a fresh install can take its place. */
export async function removeInstall(checkout: string) {
  await removeAll(checkout, await createdPaths(checkout))
}
