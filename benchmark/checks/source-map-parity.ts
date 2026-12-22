/*
 * Parity of the sourceMap option: the output (and the reported issues) of every workload of the source-map benchmark
 * and of every fuzz corpus case (with its own options) must be the same with the option on, off, and in
 * allof-merge 1.1.0. Outputs are compared by structure: the same keys in the same order, the same primitives, and the
 * same sharing (an object reached twice in one output is reached twice at the same places in the other).
 *
 *   node checks/source-map-parity.ts       # writes results/source-map-parity.json, exits 1 on a difference
 */
import fs from "node:fs"
import path from "node:path"

import * as feature from "allof-merge"
import * as base from "allof-merge-1.1"

import { SOURCE_MAP_WORKLOADS, type Unit } from "../lib/source-map-workloads.ts"
import { loadCorpus } from "../oracle.ts"

const RESULT = path.join(import.meta.dirname, "..", "results", "source-map-parity.json")

type CreateMerger = (options: Record<string, unknown>) => { merge: (value: unknown) => unknown, sourcesOf?: (output: unknown, path?: unknown[]) => unknown[] }

// the first difference between two outputs, or undefined
const difference = (a: unknown, b: unknown): string | undefined => {
  const pairs = new Map<object, object>()
  const stack: [unknown, unknown, string][] = [[a, b, ""]]
  while (stack.length) {
    const [x, y, at] = stack.pop()!
    if (typeof x !== "object" || x === null || typeof y !== "object" || y === null) {
      if (!Object.is(x, y)) { return `${at || "/"}: ${JSON.stringify(x)} vs ${JSON.stringify(y)}` }
      continue
    }
    const known = pairs.get(x)
    if (known) {
      if (known !== y) { return `${at || "/"}: shared differently` }
      continue
    }
    pairs.set(x, y)
    if (Array.isArray(x) !== Array.isArray(y)) { return `${at || "/"}: array vs object` }
    const kx = Object.keys(x)
    const ky = Object.keys(y)
    if (kx.join("\u0000") !== ky.join("\u0000")) { return `${at || "/"}: keys ${JSON.stringify(kx)} vs ${JSON.stringify(ky)}` }
    for (let i = kx.length - 1; i >= 0; i--) { stack.push([(x as any)[kx[i]], (y as any)[kx[i]], `${at}/${kx[i]}`]) }
  }
  return undefined
}

const runUnit = (createMerger: CreateMerger, unit: Unit, extra: Record<string, unknown>) => {
  const issues: unknown[] = []
  const merger = createMerger({ ...unit.options, ...extra, onIssue: (issue: unknown) => issues.push(issue) })
  let outputs: unknown[]
  try {
    outputs = unit.values.map((v) => merger.merge(v))
  } catch (error: any) {
    return { error: String(error?.message ?? error), merger }
  }
  return { outputs, issues: JSON.stringify(issues), merger }
}

interface Group { name: string, cases: number, identicalOnOff: number, identicalBase: number, differences: string[] }

const compare = (name: string, units: Unit[]): Group => {
  const group: Group = { name, cases: 0, identicalOnOff: 0, identicalBase: 0, differences: [] }
  units.forEach((unit, u) => {
    group.cases++
    const runs = {
      base: runUnit(base.createMerger as unknown as CreateMerger, unit, {}),
      off: runUnit(feature.createMerger as unknown as CreateMerger, unit, {}),
      on: runUnit(feature.createMerger as unknown as CreateMerger, unit, { sourceMap: true }),
    }
    const sameRun = (x: typeof runs.on, y: typeof runs.on): string | undefined => {
      if ("error" in x || "error" in y) { return "error" in x && "error" in y && x.error === y.error ? undefined : `throws: ${(x as any).error} vs ${(y as any).error}` }
      for (let i = 0; i < x.outputs!.length; i++) {
        const d = difference(x.outputs![i], y.outputs![i])
        if (d) { return `value ${i}: ${d}` }
      }
      return x.issues === y.issues ? undefined : "issues differ"
    }
    const onOff = sameRun(runs.off, runs.on)
    if (onOff) { group.differences.push(`${name}[${u}] off vs on: ${onOff}`) } else { group.identicalOnOff++ }
    const baseOff = sameRun(runs.base, runs.off)
    if (baseOff) { group.differences.push(`${name}[${u}] 1.1.0 vs off: ${baseOff}`) } else { group.identicalBase++ }
    // with the option off nothing is recorded
    if (!("error" in runs.off) && runs.off.outputs!.some((o) => (runs.off.merger.sourcesOf?.(o, []) ?? []).length)) {
      group.differences.push(`${name}[${u}] off: sourcesOf returns locations`)
    }
  })
  return group
}

const groups: Group[] = []
for (const w of SOURCE_MAP_WORKLOADS) {
  if (w.name === "corpus") { continue }
  groups.push(compare(w.name, w.units()))
  console.error(`${w.name}: ${JSON.stringify(groups.at(-1))}`)
}
for (const { file, cases } of loadCorpus()) {
  groups.push(compare(`corpus/${file.replace(/\.json$/, "")}`, cases.map((c) => ({ options: c.options ?? {}, values: [c.schema] }))))
  console.error(`${file}: ${groups.at(-1)!.cases} cases, ${groups.at(-1)!.differences.length} differences`)
}

const ok = groups.every((g) => g.identicalOnOff === g.cases)
fs.mkdirSync(path.dirname(RESULT), { recursive: true })
fs.writeFileSync(RESULT, JSON.stringify({ check: "source-map-parity", ok, groups }, null, 2) + "\n")
console.error(ok ? "parity: identical on every case" : "parity: DIFFERENCES")
process.exit(ok ? 0 : 1)
