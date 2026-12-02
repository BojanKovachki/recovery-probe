import { readFile } from 'node:fs/promises'
import type * as TS from 'typescript'
import { RULES, type Report, type SuspectPattern } from './rules.mjs'
import { SourceTree } from './tree.mjs'

export interface Suspect {
  pattern: SuspectPattern
  file: string
  line: number
  column: number
  /** The flagged line, trimmed. */
  code: string
  why: string
  /** The read whose failure to try, as written in the code, when it can be told. */
  read?: string
  /** How to prove or dismiss the suspect with Recovery Probe. */
  check: string
}

const CHECK: Record<SuspectPattern, string> = {
  UNKNOWN_AS_EMPTY:
    'Fail this read once. Content that disappears (check_read_recovery, discover) or files removed from disk (observe --files) confirm it.',
  FAILURE_ONLY_LOGGED:
    'Fail this read once. If its data never comes back and no error shows (check_read_recovery reports RECOVERY_NOT_OBSERVED), the failure is only logged.',
}

/** A suspect an ignore comment dismisses, and the comment. */
export interface IgnoredSuspect extends Suspect {
  ignore: {
    /** The comment's line, from 1: the suspect's own line or the one above. */
    line: number
    /** What follows `recovery-probe-ignore:`, when anything does. */
    reason?: string
  }
}

/** What a scan found: suspects, and those an ignore comment dismisses. */
export interface Findings {
  suspects: Suspect[]
  ignored: IgnoredSuspect[]
}

const IGNORE_COMMENT = /recovery-probe-ignore/
/** The reason after `recovery-probe-ignore:`, up to the end of a block comment. */
const reasonIn = (line: string) =>
  /recovery-probe-ignore:\s*(.*?)\s*(?:\*\/.*)?$/.exec(line)?.[1] || undefined

const loadTypeScript = async (): Promise<typeof TS> => {
  try {
    // CommonJS: the namespace arrives as `default` from ESM, directly elsewhere.
    const imported = (await import('typescript')) as unknown as typeof TS & {
      default?: typeof TS
    }
    return imported.default ?? imported
  } catch (error) {
    throw new Error(
      `The suspect scanner reads code with TypeScript: npm install --save-dev typescript (${(error as Error).message})`,
      { cause: error },
    )
  }
}

/** Finds the two failure-handling patterns in the given source files. */
export async function findSuspects(files: string[]): Promise<Suspect[]> {
  return (await findSuspectsAndIgnored(files)).suspects
}

/** The two patterns in the given source files, and the suspects ignore comments dismiss. */
export async function findSuspectsAndIgnored(
  files: string[],
): Promise<Findings> {
  const ts = await loadTypeScript()
  const found: Findings = { suspects: [], ignored: [] }
  for (const file of files) {
    const { suspects, ignored } = scanSourceFindings(
      ts,
      file,
      await readFile(file, 'utf8'),
    )
    found.suspects.push(...suspects)
    found.ignored.push(...ignored)
  }
  return found
}

const scriptKindOf = (ts: typeof TS, file: string): TS.ScriptKind => {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (['.ts', '.mts', '.cts'].some((end) => file.endsWith(end)))
    return ts.ScriptKind.TS
  return ts.ScriptKind.JS
}

export function scanSource(
  ts: typeof TS,
  file: string,
  text: string,
): Suspect[] {
  return scanSourceFindings(ts, file, text).suspects
}

/** The suspects in one source file, and those an ignore comment dismisses. */
export function scanSourceFindings(
  ts: typeof TS,
  file: string,
  text: string,
): Findings {
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindOf(ts, file),
  )
  const tree = new SourceTree(ts, source)
  const found: Findings = { suspects: [], ignored: [] }
  const report = reporter(file, text.split(/\r?\n/), source, found)
  const visit = (node: TS.Node) => {
    for (const rule of RULES) rule(tree, node, report)
    ts.forEachChild(node, visit)
  }
  visit(source)
  found.suspects.sort((a, b) => a.line - b.line)
  found.ignored.sort((a, b) => a.line - b.line)
  return found
}

/**
 * Adds a suspect to `found`, once per pattern and line: to its suspects, or to those ignored
 * when a comment on the line or the one above dismisses it.
 */
function reporter(
  file: string,
  lines: string[],
  source: TS.SourceFile,
  found: Findings,
): Report {
  const seen = new Set<string>()
  return (pattern, node, why, read) => {
    const { line, character } = source.getLineAndCharacterOfPosition(
      node.getStart(source),
    )
    const key = `${pattern}:${line}`
    if (seen.has(key)) return
    seen.add(key)
    const comment = [line, line - 1].find((n) =>
      IGNORE_COMMENT.test(lines[n] ?? ''),
    )
    const suspect: Suspect = {
      pattern,
      file,
      line: line + 1,
      column: character + 1,
      code: (lines[line] ?? '').trim().slice(0, 200),
      why,
      ...(read
        ? {
            read: read.getText(source).replace(/\s+/g, ' ').slice(0, 160),
          }
        : {}),
      check: CHECK[pattern],
    }
    if (comment === undefined) {
      found.suspects.push(suspect)
      return
    }
    const reason = reasonIn(lines[comment] ?? '')
    found.ignored.push({
      ...suspect,
      ignore: { line: comment + 1, ...(reason ? { reason } : {}) },
    })
  }
}
