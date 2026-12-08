/**
 * A row's entry for the sample `index`. A row missing from the sample before starts
 * over, as a new item of the same name would.
 */
export function entryWhileShown<T extends { index: number }>(
  entries: Map<string, T>,
  row: string,
  index: number,
  start: (index: number) => NoInfer<T>,
): T {
  const entry = entries.get(row)
  if (entry?.index === index - 1) {
    entry.index = index
    return entry
  }
  const started = start(index)
  entries.set(row, started)
  return started
}
