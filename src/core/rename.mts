import { rename } from 'node:fs/promises'

/** Errors Windows gives while something, such as a virus scanner, briefly holds a file open. */
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY'])
const ATTEMPTS = 10

/**
 * Renames `from` to `to`, waiting out a file Windows briefly holds open: one in a folder being
 * renamed, or the file being replaced. After a failed attempt, `settled` can say there's nothing
 * left to do, such as when another process already put `to` in place; it then returns false.
 */
export async function renameRetrying(
  from: string,
  to: string,
  settled?: () => Promise<boolean>,
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to)
      return true
    } catch (error) {
      if (settled && (await settled())) return false
      const { code } = error as NodeJS.ErrnoException
      if (!TRANSIENT.has(code ?? '') || attempt === ATTEMPTS) throw error
      await new Promise((done) => setTimeout(done, 100 * attempt))
    }
  }
}
