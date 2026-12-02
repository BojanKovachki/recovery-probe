import { relative, resolve, sep } from 'node:path'
import {
  changedSourceFiles,
  lineChanges,
  sourceFiles,
  type LineChanges,
} from './files.mjs'
import {
  findSuspectsAndIgnored,
  type IgnoredSuspect,
  type Suspect,
} from './source.mjs'

/** A suspect on a changed line that an ignore comment dismisses, and who made the dismissal. */
export interface ChangedLineIgnore extends IgnoredSuspect {
  ignore: IgnoredSuspect['ignore'] & {
    /** The change added or edited the comment, or added the flagged line under an older one. */
    addedByChange: boolean
  }
}

export interface SuspectScan {
  /** How many source files were read. */
  scanned: number
  /** File names are relative to the working directory, with forward slashes. */
  suspects: Suspect[]
  /** With `changedLinesOnly`: the suspects on changed lines that an ignore comment dismisses. */
  ignored?: ChangedLineIgnore[]
}

interface ScanOptions {
  paths?: string[]
  changedSince?: string
  changedLinesOnly?: boolean
  includeTests?: boolean
}

/** The files to scan: the given paths, or the files changed since a reference under them. */
async function filesToScan({
  paths = [],
  changedSince,
  includeTests = false,
}: ScanOptions) {
  if (!changedSince)
    return sourceFiles(paths.length ? paths : ['.'], { includeTests })
  const changed = await changedSourceFiles(changedSince, { includeTests })
  if (!paths.length) return changed
  const wanted = new Set(
    (await sourceFiles(paths, { includeTests })).map((path) => resolve(path)),
  )
  return changed.filter((path) => wanted.has(resolve(path)))
}

/** The suspect with its file relative to the working directory, with forward slashes. */
const shown = <T extends Suspect>(suspect: T): T => ({
  ...suspect,
  file: relative('.', suspect.file).split(sep).join('/'),
})

/** Whether the change added or edited the comment, or added the flagged line under an older one. */
const addedByChange = (
  { line, ignore }: IgnoredSuspect,
  lines: LineChanges | true,
) => lines === true || lines.changed.has(ignore.line) || lines.added.has(line)

/**
 * Scans the given files and directories (default: the working directory), or
 * only the files changed since `changedSince`; with both, the changed files
 * under the given paths. `changedLinesOnly` also leaves out suspects on lines
 * the change did not touch, and lists those on changed lines that an ignore
 * comment dismisses.
 */
export async function scanForSuspects(
  options: ScanOptions = {},
): Promise<SuspectScan> {
  const { changedSince, changedLinesOnly = false } = options
  if (changedLinesOnly && !changedSince)
    throw new Error('changedLinesOnly needs changedSince')
  const files = await filesToScan(options)
  const found = await findSuspectsAndIgnored(files)
  if (!changedLinesOnly)
    return { scanned: files.length, suspects: found.suspects.map(shown) }
  const changed = await lineChanges(changedSince!)
  const linesOf = (suspect: Suspect) => changed.get(resolve(suspect.file))
  const onChangedLine = (suspect: Suspect) => {
    const lines = linesOf(suspect)
    return lines === true || Boolean(lines?.changed.has(suspect.line))
  }
  return {
    scanned: files.length,
    suspects: found.suspects.filter(onChangedLine).map(shown),
    ignored: found.ignored.filter(onChangedLine).map((suspect) =>
      shown({
        ...suspect,
        ignore: {
          ...suspect.ignore,
          addedByChange: addedByChange(suspect, linesOf(suspect)!),
        },
      }),
    ),
  }
}
