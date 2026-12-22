import fs from "node:fs"
import path from "node:path"
import { describe, it, expect } from "vite-plus/test"
import type { JsonPath } from "json-crawl"

import { createMerger, merge } from "../src/index.ts"
import { loadCorpus } from "./fuzz/corpus.ts"

// the value at `path` of `doc` (own members only), or `missing`
const missing = Symbol("missing")
const at = (doc: unknown, path: JsonPath): unknown => {
  let value: any = doc
  for (const key of path) {
    if (typeof value !== "object" || value === null || !Object.prototype.hasOwnProperty.call(value, key)) { return missing }
    value = value[key]
  }
  return value
}

// every value of `output` (iterative, each object once) with its path
const walk = (output: unknown, visit: (path: JsonPath, value: unknown) => void) => {
  const seen = new Set<object>()
  const stack: { path: JsonPath, value: unknown }[] = [{ path: [], value: output }]
  while (stack.length) {
    const { path, value } = stack.pop()!
    visit(path, value)
    if (typeof value !== "object" || value === null || seen.has(value)) { continue }
    seen.add(value)
    for (const key of Object.keys(value)) {
      stack.push({ path: [...path, Array.isArray(value) ? Number(key) : key], value: (value as any)[key] })
    }
  }
}

// every source path of every value of the merged document resolves in the source document
const expectResolvable = (doc: unknown, options = {}) => {
  const merger = createMerger({ ...options, sourceMap: true })
  const output = merger.merge(doc)
  let checked = 0
  walk(output, (path) => {
    for (const source of merger.sourcesOf(output, path)) {
      expect(at(doc, source), `${path.join("/")} <- ${source.join("/")}`).not.toBe(missing)
      checked++
    }
  })
  // a merged document that is an object maps at least its root
  if (typeof output === "object" && output !== null) { expect(checked).toBeGreaterThan(0) }
  return { merger, output }
}

const s = (...path: (string | number)[]): JsonPath => path

describe("source map", () => {
  it("records nothing without the option", () => {
    const merger = createMerger()
    const output = merger.merge({ allOf: [{ type: "string" }, { minLength: 1 }] })
    expect(output).toEqual({ type: "string", minLength: 1 })
    expect(merger.sourcesOf(output)).toEqual([])
    expect(merger.sourcesOf(output, ["type"])).toEqual([])
  })

  it("keeps the merged output unchanged", () => {
    const doc = { allOf: [{ type: "object", properties: { a: { type: "string" } } }, { required: ["a"], properties: { a: { minLength: 1 } } }] }
    expect(createMerger({ sourceMap: true }).merge(doc)).toEqual(merge(doc))
  })

  it("maps inline allOf items and the node's own keywords", () => {
    const doc = { title: "T", allOf: [{ type: "string" }, { minLength: 1, maxLength: 5 }, { maxLength: 3 }] }
    const merger = createMerger({ sourceMap: true })
    const output = merger.merge(doc)
    expect(output).toEqual({ title: "T", type: "string", minLength: 1, maxLength: 3 })
    expect(merger.sourcesOf(output)).toEqual([s("allOf", 0), s("allOf", 1), s("allOf", 2), s()])
    expect(merger.sourcesOf(output, ["title"])).toEqual([s("title")])
    expect(merger.sourcesOf(output, ["type"])).toEqual([s("allOf", 0, "type")])
    expect(merger.sourcesOf(output, ["minLength"])).toEqual([s("allOf", 1, "minLength")])
    // the tightest bound comes from the item that writes it
    expect(merger.sourcesOf(output, ["maxLength"])).toEqual([s("allOf", 2, "maxLength")])
  })

  it("maps $ref items to the target", () => {
    const doc = {
      definitions: {
        Base: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      },
      properties: {
        pet: { allOf: [{ $ref: "#/definitions/Base" }, { properties: { name: { type: "string" } } }] },
      },
    }
    const merger = createMerger({ sourceMap: true })
    const output: any = merger.merge(doc)
    const pet = output.properties.pet
    expect(merger.sourcesOf(pet)).toEqual([s("definitions", "Base"), s("properties", "pet", "allOf", 1)])
    expect(merger.sourcesOf(pet, ["properties", "id", "type"])).toEqual([s("definitions", "Base", "properties", "id", "type")])
    expect(merger.sourcesOf(pet, ["properties", "name"])).toEqual([s("properties", "pet", "allOf", 1, "properties", "name")])
    expect(merger.sourcesOf(pet, ["required", 0])).toEqual([s("definitions", "Base", "required", 0)])
    // the same lookup from the root of the output
    expect(merger.sourcesOf(output, ["properties", "pet", "properties", "id", "type"])).toEqual([s("definitions", "Base", "properties", "id", "type")])
  })

  it("maps a $ref with sibling keywords (mergeRefSibling)", () => {
    const doc = { definitions: { A: { type: "string" } }, properties: { a: { $ref: "#/definitions/A", maxLength: 3 } } }
    const merger = createMerger({ sourceMap: true, mergeRefSibling: true })
    const output: any = merger.merge(doc)
    expect(output.properties.a).toEqual({ type: "string", maxLength: 3 })
    expect(merger.sourcesOf(output, ["properties", "a", "type"])).toEqual([s("definitions", "A", "type")])
    expect(merger.sourcesOf(output, ["properties", "a", "maxLength"])).toEqual([s("properties", "a", "maxLength")])
  })

  it("maps nested allOf to the innermost item", () => {
    const doc = { allOf: [{ allOf: [{ type: "object" }, { allOf: [{ required: ["a"] }] }] }, { minProperties: 1 }] }
    const merger = createMerger({ sourceMap: true })
    const output = merger.merge(doc)
    expect(output).toEqual({ type: "object", required: ["a"], minProperties: 1 })
    expect(merger.sourcesOf(output, ["type"])).toEqual([s("allOf", 0, "allOf", 0, "type")])
    expect(merger.sourcesOf(output, ["required", 0])).toEqual([s("allOf", 0, "allOf", 1, "allOf", 0, "required", 0)])
    expect(merger.sourcesOf(output, ["minProperties"])).toEqual([s("allOf", 1, "minProperties")])
  })

  it("lists every item of an overlapping property, and the item of each of its keywords", () => {
    const doc = {
      allOf: [
        { properties: { a: { type: "string", description: "first" } } },
        { properties: { a: { maxLength: 3, description: "second" }, b: { type: "number" } } },
      ],
    }
    const merger = createMerger({ sourceMap: true })
    const output: any = merger.merge(doc)
    expect(output.properties.a).toEqual({ type: "string", description: "second", maxLength: 3 })
    expect(merger.sourcesOf(output, ["properties"])).toEqual([s("allOf", 0, "properties"), s("allOf", 1, "properties")])
    expect(merger.sourcesOf(output, ["properties", "a"])).toEqual([s("allOf", 0, "properties", "a"), s("allOf", 1, "properties", "a")])
    expect(merger.sourcesOf(output, ["properties", "a", "type"])).toEqual([s("allOf", 0, "properties", "a", "type")])
    // last wins: the value is written by the second item
    expect(merger.sourcesOf(output, ["properties", "a", "description"])).toEqual([s("allOf", 1, "properties", "a", "description")])
    expect(merger.sourcesOf(output, ["properties", "b"])).toEqual([s("allOf", 1, "properties", "b")])
  })

  it("maps the members of a required union to every item that writes them", () => {
    const doc = { allOf: [{ required: ["a", "b"] }, { required: ["c", "a"] }] }
    const merger = createMerger({ sourceMap: true })
    const output: any = merger.merge(doc)
    expect(output.required).toEqual(["a", "b", "c"])
    expect(merger.sourcesOf(output, ["required"])).toEqual([s("allOf", 0, "required"), s("allOf", 1, "required")])
    expect(merger.sourcesOf(output, ["required", 0])).toEqual([s("allOf", 0, "required", 0), s("allOf", 1, "required", 1)])
    expect(merger.sourcesOf(output, ["required", 1])).toEqual([s("allOf", 0, "required", 1)])
    expect(merger.sourcesOf(output, ["required", 2])).toEqual([s("allOf", 1, "required", 0)])
  })

  it("maps a contradiction to the items of the conjunction", () => {
    const doc = { properties: { a: { allOf: [{ type: "string" }, { type: "number" }] } } }
    const merger = createMerger({ sourceMap: true })
    const output: any = merger.merge(doc)
    expect(output.properties.a).toBe(false)
    expect(merger.sourcesOf(output, ["properties", "a"])).toEqual([s("properties", "a")])
  })

  it("maps a computed keyword to the items that write it", () => {
    const doc = { allOf: [{ type: ["string", "null"] }, { type: ["string", "number"] }] }
    const merger = createMerger({ sourceMap: true })
    const output: any = merger.merge(doc)
    expect(output.type).toBe("string")
    expect(merger.sourcesOf(output, ["type"])).toEqual([s("allOf", 0, "type"), s("allOf", 1, "type")])
  })

  it("maps the branches of a oneOf product", () => {
    const doc = { allOf: [{ oneOf: [{ type: "string" }, { type: "number" }] }, { oneOf: [{ minimum: 1 }, { maxLength: 2 }] }] }
    const merger = createMerger({ sourceMap: true, dropFalseBranches: false })
    const output: any = merger.merge(doc)
    expect(output.oneOf[1]).toEqual({ type: "string", maxLength: 2 })
    expect(merger.sourcesOf(output, ["oneOf", 1])).toEqual([s("allOf", 0, "oneOf", 0), s("allOf", 1, "oneOf", 1)])
    expect(merger.sourcesOf(output, ["oneOf", 1, "maxLength"])).toEqual([s("allOf", 1, "oneOf", 1, "maxLength")])
  })

  it("maps cycles without looping", () => {
    const doc = {
      definitions: {
        Node: { allOf: [{ type: "object" }, { properties: { next: { $ref: "#/definitions/Node" }, value: { type: "string" } } }] },
      },
      properties: { root: { $ref: "#/definitions/Node" } },
    }
    const { merger, output } = expectResolvable(doc)
    const node = (output as any).definitions.Node
    expect(node.properties.next).toEqual({ $ref: "#/definitions/Node" })
    expect(merger.sourcesOf(node, ["properties", "next", "$ref"])).toEqual([s("definitions", "Node", "allOf", 1, "properties", "next", "$ref")])
    expect(merger.sourcesOf(node, ["type"])).toEqual([s("definitions", "Node", "allOf", 0, "type")])
  })

  it("maps a cycle through allOf items", () => {
    const doc = {
      type: "object",
      properties: {
        foo: { allOf: [{ description: "parent" }, { $ref: "#" }] },
      },
    }
    const { merger, output } = expectResolvable(doc)
    expect(merger.sourcesOf(output, ["properties", "foo", "description"])).toEqual([s("properties", "foo", "allOf", 0, "description")])
    expect(merger.sourcesOf(output, ["properties", "foo", "type"])).toEqual([s("type")])
  })

  it("maps a value of a merge with a separate source document", () => {
    const source = { definitions: { A: { type: "object", properties: { x: { type: "string" } } } }, root: { allOf: [{ $ref: "#/definitions/A" }, { required: ["x"] }] } }
    const merger = createMerger({ sourceMap: true })
    const output: any = merger.merge(source.root, { source })
    expect(merger.sourcesOf(output, ["properties", "x", "type"])).toEqual([s("definitions", "A", "properties", "x", "type")])
    expect(merger.sourcesOf(output, ["required", 0])).toEqual([s("root", "allOf", 1, "required", 0)])
    // a repeated call returns the cached output, mapped the same way
    expect(merger.merge(source.root, { source })).toBe(output)
    expect(merger.sourcesOf(output, ["required", 0])).toEqual([s("root", "allOf", 1, "required", 0)])
  })

  it("maps shared outputs (one $ref target merged at several places) to the target", () => {
    const doc = {
      definitions: { A: { allOf: [{ type: "object" }, { properties: { x: { type: "string" } } }] } },
      properties: { a: { $ref: "#/definitions/A" }, b: { allOf: [{ $ref: "#/definitions/A" }] } },
    }
    const { merger, output } = expectResolvable(doc)
    expect(merger.sourcesOf(output, ["properties", "b", "properties", "x", "type"])).toEqual([s("definitions", "A", "allOf", 1, "properties", "x", "type")])
  })

  it("maps distributed oneOf siblings (mergeCombinarySibling)", () => {
    const doc = { type: "object", required: ["a"], oneOf: [{ properties: { a: { type: "string" } } }, { properties: { a: { type: "number" } } }] }
    const merger = createMerger({ sourceMap: true, mergeCombinarySibling: true })
    const output: any = merger.merge(doc)
    expect(output.oneOf[1]).toEqual({ type: "object", required: ["a"], properties: { a: { type: "number" } } })
    expect(merger.sourcesOf(output, ["oneOf", 1, "required", 0])).toEqual([s("required", 0)])
    expect(merger.sourcesOf(output, ["oneOf", 1, "properties", "a", "type"])).toEqual([s("oneOf", 1, "properties", "a", "type")])
  })

  it("keeps the map with keepSourceOrder and frozen output", () => {
    const doc = { allOf: [{ properties: { b: { type: "string" } } }, { properties: { a: { type: "number" } } }] }
    const merger = createMerger({ sourceMap: true, keepSourceOrder: true, freezeOutput: true })
    const output = merger.merge(doc)
    expect(merger.sourcesOf(output, ["properties", "a", "type"])).toEqual([s("allOf", 1, "properties", "a", "type")])
  })

  it("resolves every source path of whole documents", () => {
    for (const file of ["openapi30x.json", "openapi31x.json"]) {
      const doc = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "resources", file), "utf8"))
      expectResolvable(doc)
      expectResolvable(doc, { mergeRefSibling: true, mergeCombinarySibling: true })
    }
  })

  it("gives the same output and resolvable source paths on the fuzz corpus", () => {
    let cases = 0
    for (const { cases: list } of loadCorpus()) {
      for (const c of list) {
        const options = { ...c.options }
        expect(createMerger({ ...options, sourceMap: true }).merge(c.schema), c.id).toEqual(merge(c.schema, options))
        expectResolvable(c.schema, options)
        cases++
      }
    }
    expect(cases).toBeGreaterThan(100)
  })
})
