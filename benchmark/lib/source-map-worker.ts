/*
 * One cell of the source-map benchmark in a fresh process: a variant of allof-merge on one workload, one metric.
 *
 *   node lib/source-map-worker.ts <variant> <workload> <metric>
 *
 * variant: base (allof-merge 1.1.0, the npm build of master 37e4fe8), off (this build, sourceMap not set),
 *          on (sourceMap: true, merge only), on+asd (merge + ~1 000 leaf lookups), on+all (merge + a lookup for every
 *          object and leaf of the output)
 * metric:  time     ms per workload run (every unit: create the merger, merge its values [, look up]), GC share
 *          alloc    bytes allocated per run (v8 total_allocated_bytes)
 *          retained heap held by the mergers and their outputs after the run (needs --expose-gc)
 *          lookup   on only: first lookup (indexing) apart from the following ones, all paths and the asd sample
 * Prints one JSON line.
 */
import v8 from "node:v8"
import { PerformanceObserver } from "node:perf_hooks"

import { SOURCE_MAP_WORKLOADS, type Unit } from "./source-map-workloads.ts"
import { ASD_LOOKUPS, evenly, pathsOf, type Path } from "./source-map-paths.ts"

type Variant = "base" | "off" | "on" | "on+asd" | "on+all"
type Metric = "time" | "alloc" | "retained" | "lookup"

interface Merger {
  merge: (value: unknown) => unknown
  sourcesOf?: (output: unknown, path?: Path) => unknown[]
}
type CreateMerger = (options: Record<string, unknown>) => Merger

const [variant, workloadName, metric] = process.argv.slice(2) as [Variant, string, Metric]
const workload = SOURCE_MAP_WORKLOADS.find((w) => w.name === workloadName)
if (!workload) { throw new Error(`unknown workload ${workloadName}`) }

const lib = variant === "base" ? await import("allof-merge-1.1") : await import("allof-merge")
const createMerger = lib.createMerger as unknown as CreateMerger
const sourceMap = variant !== "base" && variant !== "off"
const units: Unit[] = workload.units()

// lookups per unit and value: the paths of the reference outputs (the same on every run: merging is deterministic)
type Lookups = Path[][][]
const lookupsFor = (pick: (unitIndex: number) => Path[][]): Lookups => units.map((_, i) => pick(i))

let asdLookups: Lookups | undefined
let allLookups: Lookups | undefined
const needsPaths = variant === "on+asd" || variant === "on+all" || metric === "lookup"
if (needsPaths) {
  const outputs = units.map((u) => {
    const merger = createMerger({ ...u.options, sourceMap: true })
    return u.values.map((v) => pathsOf(merger.merge(v)))
  })
  allLookups = lookupsFor((i) => outputs[i].map((p) => p.all))
  // ~1 000 leaves spread over every output of the workload
  const leaves: { unit: number, value: number, path: Path }[] = []
  outputs.forEach((values, unit) => values.forEach((p, value) => { for (const path of p.leaves) { leaves.push({ unit, value, path }) } }))
  const sample = evenly(leaves, ASD_LOOKUPS)
  asdLookups = units.map((u) => u.values.map(() => [] as Path[]))
  for (const { unit, value, path } of sample) { asdLookups[unit][value].push(path) }
}

const count = (lookups: Lookups | undefined) => lookups ? lookups.reduce((n, u) => n + u.reduce((m, v) => m + v.length, 0), 0) : 0

const variantLookups = variant === "on+asd" ? asdLookups : variant === "on+all" ? allLookups : undefined
const options = units.map((u) => sourceMap ? { ...u.options, sourceMap: true } : u.options)

// one run of the workload; returns what must stay alive for the retained-heap metric
const run = (): unknown[] => {
  const kept: unknown[] = []
  for (let u = 0; u < units.length; u++) {
    const merger = createMerger(options[u])
    const values = units[u].values
    for (let v = 0; v < values.length; v++) {
      const output = merger.merge(values[v])
      if (variantLookups) {
        const paths = variantLookups[u][v]
        for (let p = 0; p < paths.length; p++) { merger.sourcesOf!(output, paths[p]) }
      }
      kept.push(output)
    }
    kept.push(merger)
  }
  return kept
}

const round3 = (x: number) => Math.round(x * 1000) / 1000

// warm-up: at least 5 runs and 300 ms; returns the median warm run in ms
const warm = (fn: () => unknown): number => {
  const times: number[] = []
  const until = performance.now() + 300
  for (let i = 0; i < 5 || (i < 200 && performance.now() < until); i++) {
    const t = performance.now()
    fn()
    times.push(performance.now() - t)
  }
  times.sort((a, b) => a - b)
  return times[times.length >> 1]
}

// a sample is a batch of runs that takes about 5 ms (short workloads are repeated); reported per run
const SAMPLE_MS = 5

const out: Record<string, unknown> = { variant, workload: workloadName, metric }

if (metric === "time") {
  const batch = Math.max(1, Math.ceil(SAMPLE_MS / warm(run)))
  let gcMs = 0
  const observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) { gcMs += e.duration } })
  observer.observe({ entryTypes: ["gc"] })
  const samples: number[] = []
  let total = 0
  const until = performance.now() + 1500
  while (samples.length < 30 && (samples.length < 5 || performance.now() < until)) {
    const t = performance.now()
    for (let b = 0; b < batch; b++) { run() }
    const ms = performance.now() - t
    samples.push(ms / batch)
    total += ms
  }
  await new Promise((resolve) => setTimeout(resolve, 20))
  observer.disconnect()
  out.batch = batch
  out.samples = samples.map(round3)
  out.gcShare = round3(gcMs / total)
  if (variantLookups) { out.lookups = count(variantLookups) }
} else if (metric === "alloc") {
  const batch = Math.max(1, Math.ceil(SAMPLE_MS / warm(run)))
  const bytes: number[] = []
  for (let i = 0; i < 5; i++) {
    const before = v8.getHeapStatistics().total_allocated_bytes
    for (let b = 0; b < batch; b++) { run() }
    bytes.push((v8.getHeapStatistics().total_allocated_bytes - before) / batch)
  }
  out.bytes = Math.round(Math.min(...bytes))
} else if (metric === "retained") {
  // the heap held by RETAINED_COPIES runs kept alive at once, per run: repeated full collections (ephemeron chains of
  // WeakMaps need several) before the baseline and after the runs; the median of 3 repetitions after 3 warm-up runs
  const gc = (globalThis as { gc?: () => void }).gc
  if (!gc) { throw new Error("retained needs --expose-gc") }
  const full = () => { for (let i = 0; i < 6; i++) { gc() } }
  for (let i = 0; i < 3; i++) { run() }
  const RETAINED_COPIES = 4
  const retained: number[] = []
  let kept: unknown[][] | undefined
  for (let i = 0; i < 3; i++) {
    kept = undefined
    full()
    const before = process.memoryUsage().heapUsed
    kept = []
    for (let k = 0; k < RETAINED_COPIES; k++) { kept.push(run()) }
    full()
    retained.push((process.memoryUsage().heapUsed - before) / RETAINED_COPIES)
  }
  if (kept?.length === 0) { console.error("nothing kept") }
  retained.sort((x, y) => x - y)
  out.bytes = Math.round(retained[1])
} else if (metric === "lookup") {
  if (variant !== "on") { throw new Error("lookup runs with the on variant") }
  // fresh mergers per repetition, merged without timing; the first lookup of each merger that finds a location (it
  // indexes the document of the call; with the lookups before it) is timed apart from the following ones; then the
  // same lookups again on the warm memo
  const repetition = (lookups: Lookups) => {
    const mergers = units.map((u, i) => createMerger(options[i]))
    const outputs = units.map((u, i) => u.values.map((v) => mergers[i].merge(v)))
    let first = 0
    let rest = 0
    let again = 0
    for (let u = 0; u < units.length; u++) {
      let firstDone = false
      for (let v = 0; v < outputs[u].length; v++) {
        const paths = lookups[u][v]
        let p = 0
        // the lookups up to the first one that finds a location (that one indexes the document)
        while (!firstDone && p < paths.length) {
          const t = performance.now()
          const found = mergers[u].sourcesOf!(outputs[u][v], paths[p])
          first += performance.now() - t
          firstDone = found.length > 0
          p++
        }
        const t = performance.now()
        for (; p < paths.length; p++) { mergers[u].sourcesOf!(outputs[u][v], paths[p]) }
        rest += performance.now() - t
      }
      for (let v = 0; v < outputs[u].length; v++) {
        const paths = lookups[u][v]
        const t = performance.now()
        for (let p = 0; p < paths.length; p++) { mergers[u].sourcesOf!(outputs[u][v], paths[p]) }
        again += performance.now() - t
      }
    }
    return { first, rest, again }
  }
  const measure = (lookups: Lookups) => {
    for (let i = 0; i < 3; i++) { repetition(lookups) }
    const samples: { first: number, rest: number, again: number }[] = []
    const until = performance.now() + 1500
    while (samples.length < 20 && (samples.length < 5 || performance.now() < until)) { samples.push(repetition(lookups)) }
    const firstLookups = lookups.filter((u) => u.some((v) => v.length)).length
    return {
      lookups: count(lookups),
      firstLookups,
      first: samples.map((s) => round3(s.first)),
      rest: samples.map((s) => round3(s.rest)),
      again: samples.map((s) => round3(s.again)),
    }
  }
  out.asd = measure(asdLookups!)
  out.all = measure(allLookups!)
}

console.log(JSON.stringify(out))
