/*
 * Lookup paths of a merged output: every object once (at the first path that reaches it: shared outputs and cycles are
 * not walked twice) and every primitive leaf below those objects. `asdSample` picks about 1 000 leaves evenly, the
 * number of lookups api-smart-diff makes for the changes of js-allof-200 (one per changed leaf).
 */
export type Path = (string | number)[]

export interface OutputPaths {
  all: Path[]     // every object and leaf (the worst case: a lookup for every merged node and leaf)
  leaves: Path[]  // primitive leaves only
}

export const pathsOf = (output: unknown): OutputPaths => {
  const all: Path[] = []
  const leaves: Path[] = []
  const seen = new Set<object>()
  const stack: [unknown, Path][] = [[output, []]]
  while (stack.length) {
    const [value, path] = stack.pop()!
    if (typeof value !== "object" || value === null) {
      all.push(path)
      leaves.push(path)
      continue
    }
    if (seen.has(value)) { continue }
    seen.add(value)
    all.push(path)
    const isArray = Array.isArray(value)
    const keys = Object.keys(value)
    for (let i = keys.length - 1; i >= 0; i--) {
      stack.push([(value as Record<string, unknown>)[keys[i]], [...path, isArray ? Number(keys[i]) : keys[i]]])
    }
  }
  return { all, leaves }
}

// `count` items spread evenly over `list` (all of them when it is shorter)
export const evenly = <T>(list: T[], count: number): T[] => {
  if (list.length <= count) { return list }
  const out: T[] = []
  for (let i = 0; i < count; i++) { out.push(list[Math.floor((i * list.length) / count)]) }
  return out
}

export const ASD_LOOKUPS = 1000
