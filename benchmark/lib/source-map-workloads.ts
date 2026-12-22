/*
 * Workloads of the source-map benchmark: the speed workloads of fixtures.ts, the fuzz corpus, and shapes that exercise
 * what the source map records (cyclic $refs, one merged output shared in many places, oneOf distribution, a large
 * OpenAPI document merged whole and schema by schema).
 *
 * A workload is a list of units; a unit is one merger (its options) and the values merged with it, in order. The
 * timed operation of a workload is every unit: create the merger, merge its values.
 */
import { WORKLOADS, corpusSchemas } from "../fixtures.ts"

export interface Unit {
  options: Record<string, unknown>
  values: unknown[]
}

export interface SourceMapWorkload {
  name: string
  description: string
  units: () => Unit[]
}

const fixture = (name: string) => {
  const workload = WORKLOADS.find((w) => w.name === name)
  if (!workload) { throw new Error(`no workload ${name} in fixtures.ts`) }
  return workload
}

const whole = (name: string): SourceMapWorkload => {
  const w = fixture(name)
  return { name, description: w.description, units: () => [{ options: {}, values: [w.load()] }] }
}

// N definitions in a ring: each inherits Base and the next definition through allOf, and points back to itself
const cyclic = (n: number) => {
  const definitions: Record<string, unknown> = {
    Base: { type: "object", properties: { id: { type: "string" }, kind: { enum: ["a", "b"] } }, required: ["id"] },
  }
  for (let i = 0; i < n; i++) {
    definitions[`Node${i}`] = {
      allOf: [
        { $ref: "#/definitions/Base" },
        {
          type: "object",
          properties: {
            [`v${i}`]: { type: "string", maxLength: 10 + i },
            next: { allOf: [{ $ref: `#/definitions/Node${(i + 1) % n}` }, { description: `after ${i}` }] },
            self: { $ref: `#/definitions/Node${i}` },
            children: { type: "array", items: { allOf: [{ $ref: `#/definitions/Node${(i * 7) % n}` }] } },
          },
          required: [`v${i}`],
        },
      ],
    }
  }
  return { type: "object", properties: { root: { $ref: "#/definitions/Node0" } }, definitions }
}

// one definition (an allOf of two $refs and own properties) used in `n` places: half as `allOf: [$ref]` alone (the
// same merged output is shared), half with an own description (merged per place)
const shared = (n: number) => {
  const props = (prefix: string, count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, { type: i % 2 ? "string" : "integer", description: `${prefix} ${i}` }]))
  const definitions = {
    A: { type: "object", properties: props("a", 20), required: ["a0", "a1"] },
    B: { type: "object", properties: props("b", 20), required: ["b0"] },
    Shared: { allOf: [{ $ref: "#/definitions/A" }, { $ref: "#/definitions/B" }, { properties: { a0: { minimum: 0 }, own: { type: "boolean" } }, required: ["own"] }] },
  }
  const properties = Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, i % 2
    ? { type: "array", items: { allOf: [{ $ref: "#/definitions/Shared" }] } }
    : { allOf: [{ $ref: "#/definitions/Shared" }, { description: `place ${i}` }] }]))
  return { type: "object", properties, definitions }
}

// mergeCombinarySibling: `n` objects with own properties, an inherited base and a oneOf of three variants (one a $ref)
const oneOfDistribution = (n: number) => {
  const definitions = {
    Base: { type: "object", properties: { id: { type: "string" }, created: { type: "string", format: "date-time" } }, required: ["id"] },
    Variant: { type: "object", properties: { kind: { const: "v" }, extra: { type: "number", minimum: 0 } }, required: ["kind"] },
  }
  const properties = Object.fromEntries(Array.from({ length: n }, (_, i) => [`o${i}`, {
    type: "object",
    properties: { [`own${i}`]: { type: "string" }, size: { type: "integer", maximum: 100 + i } },
    required: [`own${i}`],
    allOf: [{ $ref: "#/definitions/Base" }],
    oneOf: [
      { properties: { kind: { const: "x" }, x: { type: "string" } }, required: ["kind", "x"] },
      { properties: { kind: { const: "y" }, y: { type: "number" } }, required: ["kind"] },
      { $ref: "#/definitions/Variant" },
    ],
  }]))
  return { type: "object", properties, definitions }
}

export const SOURCE_MAP_WORKLOADS: SourceMapWorkload[] = [
  whole("data.json"),
  whole("wide-2000"),
  whole("deep-200"),
  whole("combinators-100"),
  whole("js-allof-200"),
  { name: "cyclic-50", description: "50 definitions in a ring: each inherits a base and the next definition through allOf (cyclic $refs), with a self $ref and an array of another definition", units: () => [{ options: {}, values: [cyclic(50)] }] },
  { name: "shared-500", description: "one definition (allOf of two $refs and own properties, 41 properties) used in 500 places: 250 as allOf [$ref] alone (one shared output), 250 with an own description", units: () => [{ options: {}, values: [shared(500)] }] },
  { name: "oneof-200", description: "mergeCombinarySibling: 200 objects with own properties, allOf [$ref Base] and a oneOf of three variants (one a $ref), distributed into the branches", units: () => [{ options: { mergeCombinarySibling: true }, values: [oneOfDistribution(200)] }] },
  whole("github-rest"),
  {
    name: "github-rest-schemas",
    description: "the GitHub REST description schema by schema, as api-smart-diff merges it: one merger with the document as source, every components/schemas entry merged on its own (1 016 calls)",
    units: () => {
      const doc = fixture("github-rest").load() as { components: { schemas: Record<string, unknown> } }
      return [{ options: { source: doc }, values: Object.values(doc.components.schemas) }]
    },
  },
  {
    name: "corpus",
    description: "every fuzz corpus case without allof-merge-specific options, merged one after the other, a merger per case",
    units: () => corpusSchemas().map((c) => ({ options: {}, values: [c.schema] })),
  },
]
