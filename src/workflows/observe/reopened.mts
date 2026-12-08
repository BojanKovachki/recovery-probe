import type { ObservationFinding, SeenAfterAction } from './report.mjs'
import { entryWhileShown } from './row-entry.mjs'
import type { RowSample } from './rows.mjs'

export interface RowReopenedFinding extends ObservationFinding {
  code: 'ROW_REOPENED'
  row: string
  /** The finished state the row showed before. */
  doneState: string
  /** The unfinished state it showed after it. */
  state: string
  /** Bounds of the first sample that showed `state`. */
  firstSeenMs: [number, number]
  /** End of the last sample that showed the row unfinished. */
  lastSeenMs: number
  samples: number
  /** End of the first sample that showed it finished again; null if none did. */
  doneAgainByMs: number | null
  afterAction: SeenAfterAction | null
}

interface ReopenEntry {
  /** The last sample that showed the row. */
  index: number
  /** The finished state the row showed last, if any. */
  doneState?: string
  /** Its finding while it shows an unfinished state after `doneState`. */
  reopened?: RowReopenedFinding
}

/**
 * Reports a row that showed a finished state and later an unfinished one as ROW_REOPENED:
 * one finding until the row shows a finished state again or leaves the region. Only a
 * tracked state opens one, so a row drawn for a moment without its marker does not.
 */
export class ReopenTracker {
  readonly #done: Set<string>
  readonly #tracked: Set<string>
  readonly #rows = new Map<string, ReopenEntry>()
  readonly #report: (finding: RowReopenedFinding) => void
  readonly #afterAction: (s: RowSample) => SeenAfterAction | null

  constructor(
    done: string[],
    tracked: string[],
    report: (finding: RowReopenedFinding) => void,
    afterAction: (s: RowSample) => SeenAfterAction | null,
  ) {
    this.#done = new Set(done)
    this.#tracked = new Set(tracked)
    this.#report = report
    this.#afterAction = afterAction
  }

  add(row: string, state: string, s: RowSample) {
    const entry = entryWhileShown(this.#rows, row, s.index, (index) => ({
      index,
    }))
    if (this.#done.has(state)) {
      if (entry.reopened) entry.reopened.doneAgainByMs = s.toMs
      entry.reopened = undefined
      entry.doneState = state
    } else if (entry.reopened) {
      entry.reopened.lastSeenMs = s.toMs
      entry.reopened.samples++
    } else if (entry.doneState && this.#tracked.has(state)) {
      entry.reopened = this.#finding(row, entry.doneState, state, s)
      this.#report(entry.reopened)
    }
  }

  #finding(
    row: string,
    doneState: string,
    state: string,
    s: RowSample,
  ): RowReopenedFinding {
    return {
      code: 'ROW_REOPENED',
      kind: 'observation',
      basis: 'UNFINISHED_AFTER_FINISHED',
      interval: s.interval,
      row,
      doneState,
      state,
      firstSeenMs: [s.fromMs, s.toMs],
      lastSeenMs: s.toMs,
      samples: 1,
      doneAgainByMs: null,
      afterAction: this.#afterAction(s),
      note: 'The row showed a state its configuration lists as done, then an unfinished one, while it stayed in the region. An update or a reinstall someone asked for does this too, so check it against the application logic; it is not a defect verdict.',
    }
  }
}
