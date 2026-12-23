/*
 * What the sourceMap option costs: allof-merge 1.1.0 (base) against this build with the option off, on (recording
 * only) and on with lookups (about 1 000 leaf lookups as api-smart-diff makes them, and a lookup for every object and
 * leaf of the output), on the workloads of lib/source-map-workloads.ts.
 *
 *   pnpm --dir .. run build      # this build (benchmark/node_modules/allof-merge links the parent project)
 *   node source-map.ts [time|alloc|retained|lookup ...] [--workload <name>]
 *
 * Every cell (variant × workload × metric) runs in a fresh process (lib/source-map-worker.ts). Cells of a round are
 * interleaved, their order reversed every round; base runs first and last in every round (its two series show the
 * noise). BENCH_ROUNDS overrides the number of timing rounds (default 8). Writes results/source-map.json; render the
 * README with `node report.ts`.
 */
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

import { startEnvironment } from "./lib/environment.ts"
import { SOURCE_MAP_WORKLOADS } from "./lib/source-map-workloads.ts"

const RESULT = path.join(import.meta.dirname, "results", "source-map.json")
const WORKER = path.join(import.meta.dirname, "lib", "source-map-worker.ts")

const args = process.argv.slice(2)
const only = args.indexOf("--workload") >= 0 ? args[args.indexOf("--workload") + 1] : undefined
const metrics = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--workload")
const wanted = (metric: string) => metrics.length === 0 || metrics.includes(metric)
const workloads = SOURCE_MAP_WORKLOADS.filter((w) => !only || w.name === only).map((w) => w.name)

const TIME_ROUNDS = Number(process.env.BENCH_ROUNDS ?? 8)
const ALLOC_ROUNDS = 2
const RETAINED_ROUNDS = 2
const LOOKUP_ROUNDS = 3

// the timing cells of a round: base first and last
const TIME_VARIANTS = [["base", "first"], ["off"], ["on"], ["on+asd"], ["on+all"], ["base", "last"]] as const
const ALLOC_VARIANTS = ["base", "off", "on", "on+asd", "on+all"] as const
const RETAINED_VARIANTS = ["base", "off", "on", "on+asd", "on+all"] as const

const versionOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, dir, "package.json"), "utf8")).version as string
const git = (...a: string[]) => execFileSync("git", a, { cwd: import.meta.dirname, encoding: "utf8" }).trim()

const cell = (variant: string, workload: string, metric: string): Record<string, unknown> => {
  const execArgv = metric === "retained" ? ["--expose-gc", "--max-old-space-size=8192"] : []
  const stdout = execFileSync(process.execPath, [...execArgv, WORKER, variant, workload, metric], { cwd: import.meta.dirname, encoding: "utf8", maxBuffer: 64 * 2 ** 20 })
  return JSON.parse(stdout.trim().split("\n").pop()!)
}

type Row = Record<string, unknown>
const previous = fs.existsSync(RESULT) ? JSON.parse(fs.readFileSync(RESULT, "utf8")) : undefined
const finish = startEnvironment()
const samples: Record<string, Row[]> = { time: [], alloc: [], retained: [], lookup: [] }

// runs `rounds` rounds of the cells, interleaved, order reversed every round
const rounds = (metric: string, count: number, cells: { variant: string, slot?: string, workload: string }[]) => {
  for (let round = 0; round < count; round++) {
    const order = round % 2 ? [...cells].reverse() : cells
    for (const c of order) {
      const started = Date.now()
      const { variant: _v, workload: _w, metric: _m, ...result } = cell(c.variant, c.workload, metric)
      samples[metric].push({ round, workload: c.workload, variant: c.variant, ...(c.slot ? { slot: c.slot } : {}), ...result })
      console.error(`${metric} ${round + 1}/${count} ${c.workload} ${c.variant}${c.slot ? ` (${c.slot})` : ""}: ${((Date.now() - started) / 1000).toFixed(1)} s`)
    }
  }
}

if (wanted("time")) {
  rounds("time", TIME_ROUNDS, workloads.flatMap((workload) => TIME_VARIANTS.map(([variant, slot]) => ({ variant, slot, workload }))))
}
if (wanted("alloc")) {
  rounds("alloc", ALLOC_ROUNDS, workloads.flatMap((workload) => ALLOC_VARIANTS.map((variant) => ({ variant, workload }))))
}
if (wanted("retained")) {
  rounds("retained", RETAINED_ROUNDS, workloads.flatMap((workload) => RETAINED_VARIANTS.map((variant) => ({ variant, workload }))))
}
if (wanted("lookup")) {
  rounds("lookup", LOOKUP_ROUNDS, workloads.map((workload) => ({ variant: "on", workload })))
}

// a partial run keeps the other metrics of the previous result (and says so in `config.partial`)
const merged: Record<string, Row[]> = {}
for (const metric of Object.keys(samples)) {
  merged[metric] = wanted(metric) && !only ? samples[metric] : [
    ...(previous?.samples?.[metric] ?? []).filter((r: Row) => !wanted(metric) || (only && r.workload !== only)),
    ...samples[metric],
  ]
}

const result = {
  bench: "source-map",
  environment: finish(),
  versions: {
    base: `allof-merge ${versionOf("node_modules/allof-merge-1.1")} (npm, the build of master 37e4fe8)`,
    feature: `allof-merge ${versionOf("..")} (${git("log", "-1", "--format=%h", "--", "../src")}${git("status", "--porcelain", "--", "../src").length ? ", src modified" : ""})`,
  },
  config: {
    timeRounds: TIME_ROUNDS,
    allocRounds: ALLOC_ROUNDS,
    retainedRounds: RETAINED_ROUNDS,
    lookupRounds: LOOKUP_ROUNDS,
    perProcess: "a time or alloc sample is a batch of runs of about 5 ms, reported per run; time: warm-up >= 5 runs and 300 ms, then 5-30 samples within 1.5 s; alloc: min of 5 samples after warm-up; retained: per run of 4 runs kept alive at once, median of 3 repetitions after 3 warm-up runs, 6 gc() before and after; lookup: 3 warm-up repetitions, then 5-20 within 1.5 s",
    ...(metrics.length || only ? { partial: `${metrics.join(", ") || "all metrics"}${only ? ` of ${only}` : ""} re-recorded on this date` } : {}),
  },
  workloads: SOURCE_MAP_WORKLOADS.map((w) => ({ name: w.name, description: w.description })),
  samples: merged,
}

fs.mkdirSync(path.dirname(RESULT), { recursive: true })
fs.writeFileSync(RESULT, JSON.stringify(result, null, 2) + "\n")
console.error(`wrote ${path.relative(process.cwd(), RESULT)} (load ${result.environment.load})`)
