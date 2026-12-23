import { JSON_ROOT_KEY, type JsonPath, type SyncCloneHook, syncClone } from "json-crawl"

import type { MergeOptions, MergeRule, MergeRules, Merger, RefAnnotations, SourceLocation } from "./types.ts"
import { type IssueHint, type MergeIssue, type MergeIssueCode, type MergeIssueSeverity, ISSUE_MESSAGES, MERGE_ISSUES, atLevel } from "./issues.ts"
import { type JsonSchemaVersion, asyncApiMergeRules, asyncApiSchemaMergeRules, detectAsyncApiVersion, graphapiMergeRules, jsonSchemaMergeRules, openApiJsonSchemaMergeRules, openApiMergeRules, unwrapSchemaFormat } from "./rules/index.ts"
import { canonicalKey, dedupeValues, deepEqual, isAnchorPointer, isAnyOfNode, isEmptyObject, isOneOfNode, isPlainObject, isRefNode, parseRef } from "./utils.ts"
import { buildPointer, parsePointer } from "./pointer.ts"
import { type ResolutionIndex, type ResolveResult, createResolutionIndex } from "./resolve.ts"
import { mergeCombinarySibling } from "./resolvers/combinary.ts"
import { productBranches } from "./resolvers/basic.ts"
import { type IntersectContext, UNCHANGED, intersect, isAllOfMergeRule, resolveMergeSettings } from "./intersect.ts"
import { containerOrigin } from "./groups/common.ts"
import { ErrorMessage } from "./errors.ts"
import { simplifySchema } from "./simplify.ts"
import { engine } from "./engine.ts"
import { hasOwn, safeClone, safeSet } from "./safe.ts"
import { LazyWeakMap, LazyWeakSet } from "./lazy.ts"
import { enterFreshScope } from "./fresh.ts"

export { DEFAULT_BRANCH_BUDGET } from "./intersect.ts"

const isContainerKey = (key: unknown): key is "properties" | "patternProperties" => key === "properties" || key === "patternProperties"

// key under which the clone of the current node is written into `state.node`: json-crawl passes `key: undefined`
// for the root only, and syncClone keeps the root's clone under JSON_ROOT_KEY ("#") of its holder object
const cloneKey = (key: string | number | undefined): string | number => key === undefined ? JSON_ROOT_KEY : key

// siblings that other parts of a document may point into: kept next to a contradiction
const CONTAINER_SIBLINGS = ["definitions", "$defs", "components", "$id", "id", "$anchor", "$dynamicAnchor", "$schema", "$vocabulary"]

// annotations "omit" drops when they arrive only through a $ref (#222)
export const DEFAULT_OMITTED_ANNOTATIONS: readonly string[] = Object.freeze(["title", "description", "$comment"])

// predicate of the inherited annotation keys to drop (undefined: "merge", nothing is dropped)
const inheritedKeyFilter = (option: RefAnnotations | undefined): ((key: string) => boolean) | undefined => {
  const list = option === "omit" ? DEFAULT_OMITTED_ANNOTATIONS : Array.isArray(option) ? option : undefined
  if (!list) { return undefined }
  const exact = new Set<string>()
  const prefixes: string[] = []
  for (const entry of list) {
    if (typeof entry !== "string" || !entry) { continue }
    if (entry.endsWith("*")) {
      prefixes.push(entry.slice(0, -1))
    } else {
      exact.add(entry)
    }
  }
  if (!exact.size && !prefixes.length) { return undefined }
  return (key) => exact.has(key) || prefixes.some((prefix) => key.startsWith(prefix))
}

/**
 * The JSON Schema draft of a `$schema` / `jsonSchemaDialect` URI: draft-04, draft-06, draft-07, or 2020-12 for
 * 2019-09 and 2020-12 (whose merge rules are the same); undefined for anything else.
 */
export const jsonSchemaDraftOf = (uri: unknown): JsonSchemaVersion | undefined => {
  if (typeof uri !== "string") { return undefined }
  const match = /json-schema\.org\/(?:draft-0?([467])\/|draft\/(2019-09|2020-12)\/)/.exec(uri)
  if (!match) { return undefined }
  return match[1] ? `draft-0${match[1]}` as JsonSchemaVersion : "2020-12"
}

const OPENAPI_30 = /^3\.0(?:\.\d+)?(?:-[\w.]+)?$/
const OPENAPI_3X = /^3\.[1-9]\d*(?:\.\d+)?(?:-[\w.]+)?$/

/**
 * The document rules of `data` (used by `merge` when no rules are given): OpenAPI 3.0.x / 3.1+ (exact version
 * strings; a 3.1 `jsonSchemaDialect` naming draft-04/06/07 schemas selects those schema rules), AsyncAPI 2.x / 3.x,
 * GraphApi, else JSON Schema with the draft of `$schema` (draft-06 when absent or unknown).
 */
export const selectMergeRules = (data: unknown): MergeRules => {
  if (typeof data !== "object" || !data) { return jsonSchemaMergeRules() }
  const doc = data as Record<string, unknown>

  if (hasOwn(doc, "openapi") && typeof doc.openapi === "string") {
    if (OPENAPI_30.test(doc.openapi)) { return openApiMergeRules("3.0.x") }
    if (OPENAPI_3X.test(doc.openapi)) {
      const dialect = hasOwn(doc, "jsonSchemaDialect") ? jsonSchemaDraftOf(doc.jsonSchemaDialect) : undefined
      return openApiMergeRules("3.1.x", undefined, dialect)
    }
  }
  const asyncApiVersion = detectAsyncApiVersion(doc)
  if (asyncApiVersion) { return asyncApiMergeRules(asyncApiVersion) }
  // if ("swagger" in data && typeof data.swagger === "string" && /2.+/.test(data?.swagger)) return swagger2MergeRules
  if (hasOwn(doc, "graphapi") && typeof doc.graphapi === "string") return graphapiMergeRules
  return jsonSchemaMergeRules((hasOwn(doc, "$schema") && jsonSchemaDraftOf(doc.$schema)) || "draft-06")
}

export type SchemaDialect = JsonSchemaVersion | "2019-09" | "openapi-3.0" | "openapi-3.1" | "asyncapi-schema"

/**
 * The schema-level rules allof-merge uses at a schema location of `dialect`: a JSON Schema draft (or a `$schema`
 * URI), the OpenAPI 3.0 / 3.1 schema rules (strict 3.0.3 `nullable`, numeric format lattice, `discriminator`), the
 * AsyncAPI schema (`"asyncapi-schema"`), or an AsyncAPI `schemaFormat` string. `undefined` for a schemaFormat that
 * is not JSON Schema (Avro, RAML, ...): such a value is not merged. For consumers that merge single schemas.
 */
export const schemaMergeRulesFor = (dialect: SchemaDialect | string): MergeRules | undefined => {
  switch (dialect) {
    case "draft-04": case "draft-06": case "draft-07": case "2020-12": return jsonSchemaMergeRules(dialect)
    case "2019-09": return jsonSchemaMergeRules("2020-12")
    case "openapi-3.0": return openApiJsonSchemaMergeRules("3.0.x")
    case "openapi-3.1": return openApiJsonSchemaMergeRules("3.1.x")
    case "asyncapi-schema": return asyncApiSchemaMergeRules(undefined)
  }
  const draft = jsonSchemaDraftOf(dialect)
  return draft ? jsonSchemaMergeRules(draft) : asyncApiSchemaMergeRules(dialect)
}

export const merge = (value: unknown, options?: MergeOptions) => {
  return createMerger(options).merge(value)
}

/** `merge` that also returns every issue at or above `options.issueLevel` (`options.onIssue` is still called). */
export const mergeWithIssues = (value: unknown, options: MergeOptions = {}): { result: unknown, issues: MergeIssue[] } => {
  const issues: MergeIssue[] = []
  const { onIssue } = options
  const result = createMerger({
    ...options,
    onIssue: (issue) => {
      issues.push(issue)
      onIssue?.(issue)
    },
  }).merge(value)
  return { result, issues }
}

export const allOfResolverHook = (options?: MergeOptions): SyncCloneHook<{}> => {
  return createMerger(options).hook
}

// members of a rewritten node that keep their meaning: container siblings are kept next to a merged node and next to
// a contradiction, so a pointer into them (`#/definitions/A/definitions/B`) does not run "through" the node
const UNAFFECTED_MEMBERS = new Set(["definitions", "$defs", "components"])

// every distinct local $ref string of `output` (iterative, each instance visited once); `skip` holds $ref nodes the
// merge emitted itself (cycle re-entries to output locations, rewritten links), which are valid by construction
const collectLocalRefs = (output: unknown, skip?: { has(value: object): boolean }): Set<string> => {
  const refs = new Set<string>()
  if (typeof output !== "object" || output === null) { return refs }
  const seen = new Set<object>()
  const stack: object[] = [output]
  while (stack.length) {
    const node = stack.pop() as Record<string, unknown>
    if (seen.has(node)) { continue }
    seen.add(node)
    if (!Array.isArray(node) && typeof node.$ref === "string" && !parseRef(node.$ref).filePath && !skip?.has(node)) { refs.add(node.$ref) }
    for (const key of Object.keys(node)) {
      const child = node[key]
      if (typeof child === "object" && child !== null && !seen.has(child)) { stack.push(child) }
    }
  }
  return refs
}

// the decoded segments of a local `$ref` / pointer
const segmentsOf = (ref: string): string[] => parseRef(ref).jsonPath

// `prefix` is a proper prefix of `segments`
const isPrefix = (prefix: string[], segments: string[]): boolean => {
  if (prefix.length >= segments.length) { return false }
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== segments[i]) { return false }
  }
  return true
}

const isCombinaryKey = (key: unknown): key is "oneOf" | "anyOf" => key === "oneOf" || key === "anyOf"

const hasUnevaluated = (item: Record<string, unknown>): boolean => hasOwn(item, "unevaluatedProperties") || hasOwn(item, "unevaluatedItems")

interface SplitNode {
  allOf?: unknown[]              // the allOf array (undefined when absent or not an array)
  sibling: Record<string, any>   // every other key
  hasSibling: boolean
}

const splitNode = (node: Record<string, any>): SplitNode => {
  const sibling: Record<string, any> = {}
  let hasSibling = false
  for (const key of Object.keys(node)) {
    if (key === "allOf") { continue }
    safeSet(sibling, key, node[key])
    hasSibling = true
  }
  return { allOf: Array.isArray(node.allOf) ? node.allOf : undefined, sibling, hasSibling }
}

interface MemoEntry {
  origin: object                 // the input node whose merge created the entry
  source: unknown                // the document of the call that created the entry
  frame?: Frame                  // the frame that created the entry (its output location, for re-entries)
  node?: unknown
  done: boolean
  aborted?: boolean              // the run that created the entry was interrupted
  issues?: RecordedIssues        // the issues raised while the entry was merged (replayed on every reuse)
}

// issues raised while an output was created, with paths in the coordinates of the call that created it
interface RecordedIssues {
  source: unknown                // the document of that call (source pointers are only kept for the same document)
  depth: number                  // path length of the output's location in that call
  issues: MergeIssue[]
}

interface TrieNode {
  next: WeakMap<object, TrieNode>
  entry?: MemoEntry
}

// memo of merge results keyed by the identity tuple of the merged items; weakly keyed, so that entries of items
// that are no longer reachable are collected
class TupleMemo {
  private root: TrieNode = { next: new WeakMap() }

  get(items: object[]): MemoEntry | undefined {
    let node = this.root
    for (const item of items) {
      const next = node.next.get(item)
      if (!next) { return undefined }
      node = next
    }
    return node.entry && !node.entry.aborted ? node.entry : undefined
  }

  set(items: object[], entry: MemoEntry): void {
    let node = this.root
    for (const item of items) {
      let next = node.next.get(item)
      if (!next) {
        next = { next: new WeakMap() }
        node.next.set(item, next)
      }
      node = next
    }
    node.entry = entry
  }
}

// never the clone of a node: popping down to it finishes every frame
const FLUSH = Object.freeze({})

// separates the merged items from the kept (unevaluated*) fragments in a memo key
const FRAGMENT_MARK = Object.freeze({})
// separates the items of a memo key from the same items in source order (keepSourceOrder)
const ORDER_MARK = Object.freeze({})

// one object node on the current clone path
interface Frame {
  value: object                                 // the input node
  holder: Record<string | number, unknown>      // the output container its clone is written into
  key: string | number
  depth: number                                 // path length of the node
  rewalk: boolean                               // a container cloned again inside its own subtree (cycle)
  noMerge: boolean                              // copied without merging (maxDepth / maxRefExpansion)
  counts?: Map<object, number>                  // $ref targets inlined in this subtree -> times
  sharedCounts?: boolean                        // `counts` is another output's map (copy before writing)
  tainted?: boolean                             // the subtree holds a cycle $ref into the call's source (or into the
                                                // call's output, or a site: then the output is local to the call)
  at: At                                        // the hook context (its path is the output location of the node)
  rules: unknown                                // the node's rules (the done memo is per rules)
  site?: Site                                   // the node is a $ref replaced by a copy of its target
  fresh?: boolean                               // an `{ allOf }` node the engine created: no identity bookkeeping
  issues?: MergeIssue[]                         // issues raised in the subtree (recorded for replay)
}

// a `$ref` whose pointer runs through a node the merge rewrites, replaced by a copy of the original target during the
// clone pass; after the pass the copy becomes a link again when the merged output holds an equal value
interface Site {
  node: Record<string, any>                     // the input $ref node
  rest: Record<string, any> | null              // its siblings
  rules: MergeRules                             // the node's rules
  path: string                                  // output pointer where the copy was built
  candidates: string[]                          // pointers whose merged value may equal the target: the pointer itself
                                                // and its matching location (allOf member segments removed)
}

// the state of one merge call. Collections that only some merges need (whole-document link bookkeeping, $ref inlining,
// issue de-duplication) are created on first use, so a small merge allocates little
class CallState {
  readonly index: ResolutionIndex
  readonly memo: TupleMemo
  readonly budget: { remaining: number }
  readonly stack: Frame[] = []
  readonly active = new Map<object, Frame>()    // input nodes of the frames (the current path) -> their first frame
  readonly done = new WeakMap<object, DoneEntry>() // input node -> finished output per rules (shared, like json-crawl's
                                                // safe clone; the same instance under other rules is merged again)
  expanded = 0                                  // schema nodes copied in by $ref inlining in this call (expansionBudget)
  ownerRefs = false                             // a $ref whose pointer runs through a rewritable node was met or written
  wholeDocument = false                         // refs resolve against the value being cloned (no other source)
  readonly prior?: Set<string>                  // issues raised by the earlier rounds of this merge
  readonly issues: MergeIssue[] = []            // every issue raised or replayed in this call (result cache)
  readonly fresh = new Set<object>()            // `{ allOf }` nodes the engine created in this call (src/fresh.ts)
  #carried?: { seen: Set<string>, reported: Set<unknown> }
  #outputCounts?: WeakMap<object, Map<object, number>>
  #finished?: WeakSet<object>
  #inlined?: Map<object, number>
  #reported?: Set<unknown>
  #rewritten?: Set<object>
  #owners?: Map<string, object[]>
  #sites?: Map<object, Site>
  #siteNodes?: Map<object, Site>
  #sitePositions?: { holder: Record<string | number, unknown>, key: string | number, site: Site }[]
  #asyncApi3?: boolean
  #shifts?: WeakMap<object, Partial<Record<"oneOf" | "anyOf", (number | undefined)[]>>>
  #issueKeys?: Set<string>
  #seen?: Set<string>
  #verified?: WeakSet<object>
  #unclean?: WeakSet<object>

  constructor(index: ResolutionIndex, memo: TupleMemo, branchBudget: number, carried?: { seen: Set<string>, reported: Set<unknown> }) {
    this.index = index
    this.memo = memo
    this.budget = { remaining: branchBudget }
    this.prior = carried?.seen
    this.#carried = carried
  }

  get outputCounts(): WeakMap<object, Map<object, number>> { return this.#outputCounts ??= new WeakMap() }
  // outputs already finished by the frame that created them
  get finished(): WeakSet<object> { return this.#finished ??= new WeakSet() }
  // $ref target -> logical inlinings in this call
  get inlined(): Map<object, number> { return this.#inlined ??= new Map() }
  get reported(): Set<unknown> { return this.#reported ??= new Set(this.#carried?.reported) }
  // input nodes the merge rewrote: allOf merged, $ref sibling merged, oneOf/anyOf sibling distributed
  get rewritten(): Set<object> { return this.#rewritten ??= new Set() }
  get hasRewritten(): boolean { return !!this.#rewritten?.size }
  // $ref -> the rewritable nodes its pointer runs through (memo)
  get owners(): Map<string, object[]> { return this.#owners ??= new Map() }
  // output copy -> its site
  get sites(): Map<object, Site> { return this.#sites ??= new Map() }
  // input $ref node -> its site
  get siteNodes(): Map<object, Site> { return this.#siteNodes ??= new Map() }
  // non-object copies
  get sitePositions(): { holder: Record<string | number, unknown>, key: string | number, site: Site }[] { return this.#sitePositions ??= [] }
  // AsyncAPI 3.x source: $ref targets that are Multi Format Schema Objects are unwrapped or kept
  get asyncApi3(): boolean { return this.#asyncApi3 ??= detectAsyncApiVersion(this.index.source) === "3.0" }
  // output node -> old branch index -> new index, for branches dropFalseBranches / dedupeAnyOf moved (undefined:
  // removed)
  get shifts(): WeakMap<object, Partial<Record<"oneOf" | "anyOf", (number | undefined)[]>>> { return this.#shifts ??= new WeakMap() }
  // issues delivered in this call (de-duplication)
  get issueKeys(): Set<string> { return this.#issueKeys ??= new Set(this.#carried?.seen) }
  // issues raised in this call (and in its earlier rounds)
  get seen(): Set<string> { return this.#seen ??= new Set(this.#carried?.seen) }
  // clean subtrees whose $refs keep their meaning (rule 6)
  get verified(): WeakSet<object> { return this.#verified ??= new WeakSet() }
  // clean subtrees holding a $ref through a rewritten node (rule 6)
  get unclean(): WeakSet<object> { return this.#unclean ??= new WeakSet() }
  get hasUnclean(): boolean { return this.#unclean !== undefined }
}

// the call state of a merger before its first clone pass (never written to)
const IDLE_CALL = new CallState(createResolutionIndex(undefined), new TupleMemo(), 0)

// intersect, recording the `{ allOf }` nodes it creates as fresh nodes of the call
const intersectIn = (c: CallState, items: Record<string, any>[], ctx: IntersectContext): ReturnType<typeof intersect> => {
  const previous = enterFreshScope(c.fresh)
  try {
    return intersect(items, ctx)
  } finally {
    enterFreshScope(previous)
  }
}

// finished outputs of one input node, per rules identity (usually one)
interface DoneEntry {
  rules: unknown
  output: unknown
  more?: { rules: unknown, output: unknown }[]
}

const NOT_DONE: unique symbol = Symbol("not done")

// depth up to which a merged node's path is read and handed to intersect; deeper paths take O(depth) to build, so
// intersect gets the context and reads the path only if a rule or resolver needs it
const EAGER_PATH_DEPTH = 128

// subtreeHeight of a subtree that needs work
const DIRTY = -1

const doneGet = (done: WeakMap<object, DoneEntry>, value: object, rules: unknown): unknown => {
  const entry = done.get(value)
  if (!entry) { return NOT_DONE }
  if (entry.rules === rules) { return entry.output }
  const other = entry.more?.find((item) => item.rules === rules)
  return other ? other.output : NOT_DONE
}

const doneSet = (done: WeakMap<object, DoneEntry>, value: object, rules: unknown, output: unknown) => {
  const entry = done.get(value)
  if (!entry) {
    done.set(value, { rules, output })
  } else if (entry.rules !== rules && !entry.more?.some((item) => item.rules === rules)) {
    (entry.more ??= []).push({ rules, output })
  }
}

interface InlinedTarget {
  target: object
  ref: string
}

interface Collected {
  items: any[]
  broken: { ref: string, code: "broken-ref" | "ref-cycle" | "external-ref" }[]
  unevaluated: object[]          // items kept whole because of their own unevaluated*
  withoutSibling: number
  fragments: object[]
  targets: InlinedTarget[]
  malformed: unknown[]
  unmergeable: { message: string, ref: string }[] // $refs to schemas in a format that is not JSON Schema (kept)
  limited?: InlinedTarget & { budget: boolean } // a target already inlined maxRefExpansion times, or the expansion
                                                // budget is spent (collecting stopped)
  source?: SourceCall             // sourceMap: the call that merged the node (set when the output is recorded)
  written?: Written[]            // keepSourceOrder: every key of every item, in the order the source writes them
  interleaved?: boolean          // keepSourceOrder: the keys of an item are placed among the parts of another object
}

// sourceMap: what a lookup needs of the call that merged a node: the value passed to merge (a part written in it is
// located in it), the index of the call's source (a $ref target is located in the source), and the merged node with
// its path in the clone (the path of the node in the value, unless the node is inside inlined content)
interface SourceCall {
  value: unknown
  index: ResolutionIndex
  node: unknown
  at: JsonPath
}

// sourceMap: the values a merged output is merged from (a Collected, or the value of a call whose root is not merged)
interface SourceRecord {
  items: unknown[]
  source?: SourceCall
}

// sourceMap: how an input value is reached from another one: a member of its allOf (or of a oneOf / anyOf the merge
// distributed), at `index` of `key`
interface MemberLink {
  parent: object
  key: string
  index: number
}

// sourceMap: the steps from the anchor of a location, as a list linked from the last step (built into a path only for
// the locations a lookup returns)
interface Step {
  up: Step | undefined
  key: string | number
}

// sourceMap: a location while a path is walked: the value there, the input value it is found below (`anchor`, placed
// through the call of `record`) and the steps from it
interface Place {
  document: unknown
  path: JsonPath
}

// sourceMap: the most links followed to place one value (a chain of allOf members and $ref targets)
const MAX_LINK_DEPTH = 64

// sourcesOf of a merger without the option
const NO_SOURCES = (): SourceLocation[] => []

interface Location {
  node: unknown
  anchor: object
  record: SourceRecord
  steps: Step | undefined
}

// keepSourceOrder: where a part of a merged node is written. A number: a part of its own at that key position of the
// object that holds it (allOf members at the position of `allOf`, in member order); an object: content of that
// object, whose keys are placed by its key order among its other parts (the sibling content of a node)
type Placement = number | object

// the placements of the items handed to collectItems, and of the sibling content (by its own key order when undefined)
interface ItemsOrder {
  placements: Placement[]
  sibling?: object
}

// a part in source order: the collected items whose keys are placed in it, and the parts written inside it
interface OrderPart {
  items: { index: number, source: object | undefined }[]
  parts: { at: number, sub: number, part: OrderPart }[]
}

// a part written at key position `at` (allOf members: `sub` is the member index) of `place`
const partOf = (place: OrderPart, at: number, sub: number): OrderPart => {
  const part: OrderPart = { items: [], parts: [] }
  place.parts.push({ at, sub, part })
  return part
}

// where an item with `placement` in `place` is collected: a part of its own, or `place` with the given key order
const placed = (place: OrderPart, placement: Placement, sub: number): { place: OrderPart, src: object | undefined } => {
  return typeof placement === "number" ? { place: partOf(place, placement, sub), src: undefined } : { place, src: placement }
}

// a key of a collected item
interface Written {
  index: number                  // the item
  key: string
}

// a key position after every position of the source (a part whose place is unknown)
const LAST_POSITION = Number.MAX_SAFE_INTEGER

// objects merged from several sources (`mergeObjects`) nested deeper than this keep their order
const MAX_ORDER_DEPTH = 64

// `map` with its keys in order of first appearance in `maps` (keys that are in none of them last), and so are the
// objects in it that were merged from several of their values; the same object when that is its order
const keysInOrder = (map: Record<string, unknown>, maps: Record<string, unknown>[], depth = 0): Record<string, unknown> => {
  // key -> its object values in `maps`, in order (the key's order is the order of this map)
  const order = new Map<string, Record<string, unknown>[]>()
  for (const source of maps) {
    for (const key of Object.keys(source)) {
      let nested = order.get(key)
      if (!nested) { order.set(key, nested = []) }
      if (isPlainObject(source[key])) { nested.push(source[key]) }
    }
  }
  const places = new Map<string, number>()
  for (const key of order.keys()) { places.set(key, places.size) }
  const keys = Object.keys(map)
  const sorted = [...keys].sort((a, b) => (places.get(a) ?? LAST_POSITION) - (places.get(b) ?? LAST_POSITION))
  let changed = sorted.some((key, i) => key !== keys[i])
  const values: Record<string, unknown> = {}
  for (const key of keys) {
    let value = map[key]
    if (isPlainObject(value) && depth < MAX_ORDER_DEPTH) {
      const nested = order.get(key)
      if (nested && nested.length > 1 && !nested.includes(value)) { value = keysInOrder(value, nested, depth + 1) }
    }
    if (value !== map[key]) { changed = true }
    safeSet(values, key, value)
  }
  if (!changed) { return map }
  const result: Record<string, unknown> = {}
  for (const key of sorted) { safeSet(result, key, values[key]) }
  return result
}

// `members` in order of first appearance in `lists` (members that are in none of them last, objects compared
// structurally); the same array when that is its order
const membersInOrder = (members: unknown[], lists: unknown[][]): unknown[] => {
  if (lists.length < 2 || members.length < 2) { return members }
  // member -> first index: primitives by value, objects by canonical key (structural); objects without a key by deepEqual
  const primitives = new Map<unknown, number>()
  const keyed = new Map<string, number>()
  const unkeyed: { value: unknown, index: number }[] = []
  let index = 0
  for (const list of lists) {
    for (const member of list) {
      if (typeof member !== "object" || member === null) {
        if (!primitives.has(member)) { primitives.set(member, index) }
      } else {
        const key = canonicalKey(member)
        if (key === undefined) {
          unkeyed.push({ value: member, index })
        } else if (!keyed.has(key)) {
          keyed.set(key, index)
        }
      }
      index++
    }
  }
  const placeOf = (member: unknown): number => {
    if (typeof member !== "object" || member === null) { return primitives.get(member) ?? LAST_POSITION }
    const key = canonicalKey(member)
    if (key !== undefined) { return keyed.get(key) ?? LAST_POSITION }
    return unkeyed.find((entry) => deepEqual(entry.value, member))?.index ?? LAST_POSITION
  }
  const places = members.map(placeOf)
  if (places.every((place, i) => !i || places[i - 1] <= place)) { return members }
  const indexes = members.map((_, i) => i).sort((a, b) => places[a] - places[b])
  return indexes.map((i) => members[i])
}

type RefOrigin = { $ref: string }

// where a problem is reported: the hook context, whose `path` is read only when a callback needs it
type At = { readonly path: JsonPath }

interface Work {
  item: unknown
  nodeLevel: boolean       // the node's own sibling content (its unevaluated* may be merged)
  chain?: Set<object>      // $ref nodes followed to reach this item (a chain never branches, so it is shared)
  origin?: RefOrigin       // first $ref item of the chain
  via?: string             // the $ref that resolved to this item
  inlined?: boolean        // reached through a $ref: the item's identity keywords are not copied
  inherited?: boolean      // reached through a $ref that is merged (not a reference resolution): the item's
                           // annotations listed by refAnnotations are not copied (#222)
  resolution?: boolean     // a $ref item whose target is read as the item's own content (a copy, a oneOf/anyOf
                           // branch distributed by mergeCombinarySibling): its target keeps its annotations
  place?: OrderPart        // keepSourceOrder: the part the item's keys are placed in
  src?: object             // keepSourceOrder: the object whose key order places the item's keys (default: the item)
}

// identity keywords: only the merged node's own survive; those of $ref-inlined items would duplicate ids/anchors
const IDENTITY_KEYS = ["$id", "id", "$anchor", "$dynamicAnchor", "$schema", "$vocabulary"]

const isIdentityKey = (item: Record<string, unknown>, key: string): boolean =>
  IDENTITY_KEYS.includes(key) && (key !== "id" || typeof item.id === "string")

// deep-freezes a value once per instance (shared instances and already frozen subtrees are skipped)
const deepFreeze = <T>(value: T): T => {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) { return value }
  const stack: object[] = [value as unknown as object]
  while (stack.length) {
    const node = stack.pop() as Record<string, unknown>
    if (Object.isFrozen(node)) { continue }
    Object.freeze(node)
    for (const key of Object.keys(node)) {
      const child = node[key]
      if (typeof child === "object" && child !== null && !Object.isFrozen(child)) { stack.push(child) }
    }
  }
  return value
}

/**
 * Creates a reusable merger: the resolution index (per `source` instance), the merge memo (per rules, per source and
 * per item-identity tuple) and the sibling-spread cache live for the lifetime of the merger, so repeated `merge` calls
 * on the same document (or the same `hook` used with several `syncClone` calls) share the work and the merged instances.
 *
 * Output contract: the result never contains cyclic JavaScript references. Every cycle re-entry (an object that is
 * being cloned higher up the path, or a conjunction that is being merged higher up the path) is written as
 * `{ $ref: "#<pointer>" }` to the location of the originating node in `source` (the unmerged original, which is
 * semantically equal); when that pointer runs through a node the merge rewrites, a whole-document merge points to the
 * output location of the re-entered node instead; when the node is not part of `source` the conjunction is
 * kept as `allOf`. Links stay links: in a whole-document merge, a `$ref` whose pointer runs
 * through a node the merge rewrites is rewritten to the matching merged location when the value there equals the
 * original target, and replaced by a copy of the target otherwise (see `relink`).
 * With `syncClone` and the raw `hook`, pass `{ circular: false }` (as `merge` does) so that json-crawl's own identity memo
 * does not reintroduce shared cyclic instances.
 */
export const createMerger = (options: MergeOptions = {}): Merger => {
  const { mergeRefSibling, mergeCombinarySibling: mergeCombinary, onMergeError, onRefResolveError } = options
  const keepSourceOrder = options.keepSourceOrder === true
  const mapSources = options.sourceMap === true
  const settings = resolveMergeSettings(options)
  const notEmpty = settings.unsatisfiable === "not-empty"

  const unsatisfiable = (): unknown => notEmpty ? { not: {} } : false
  const isUnsatisfiable = (value: unknown): boolean => {
    return value === false || (notEmpty && isPlainObject(value) && Object.keys(value).length === 1 && isEmptyObject(value.not))
  }

  // ---- issues ----
  const issueLevel: MergeIssueSeverity = options.issueLevel === "error" ? "error" : "warning"
  // output -> the issues raised while it was created: replayed (with the current location as path prefix) whenever
  // the output is reused, by this call or a later one, so every call reports the same issues
  const recorded = new LazyWeakMap<object, RecordedIssues>()
  // a whole-document merge that re-merges (keep-unmerged fallback) carries the issues and once-tokens of its earlier rounds into
  // the next one: an issue (and its legacy callback) is delivered once, whichever round raised it
  let carry: { seen: Set<string>, reported: Set<unknown> } | undefined
  // per-call override of onIssue (merger.merge(value, { onIssue }))
  let callSink: ((issue: MergeIssue) => void) | undefined
  let hasCallSink = false

  const activeSink = () => hasCallSink ? callSink : options.onIssue

  const pointerIn = (index: ResolutionIndex, node: unknown): string | undefined => {
    if (typeof node !== "object" || node === null || index.source === undefined) { return undefined }
    const pointer = index.pointerOf(node)
    return pointer === undefined ? undefined : `#${pointer}`
  }

  // the source pointer is computed when a sink listens (pointerOf indexes the whole source once); otherwise the node
  // is remembered, so that a later replay to a sink (memo hit, result cache) can still compute it
  const pendingPointers = new LazyWeakMap<MergeIssue, { index: ResolutionIndex, node: unknown }>()

  const setPointer = (issue: MergeIssue, index: ResolutionIndex, node: unknown) => {
    if (activeSink()) {
      const pointer = pointerIn(index, node)
      if (pointer === undefined) {
        delete issue.sourcePointer
      } else {
        issue.sourcePointer = pointer
      }
    } else {
      delete issue.sourcePointer
      if (typeof node === "object" && node !== null) { pendingPointers.set(issue, { index, node }) }
    }
  }

  // the source pointer of a recorded issue (computed now when it was pending)
  const pointerOfIssue = (issue: MergeIssue): string | undefined => {
    if (issue.sourcePointer !== undefined) { return issue.sourcePointer }
    const pending = pendingPointers.get(issue)
    return pending ? pointerIn(pending.index, pending.node) : undefined
  }

  const freezeIssue = (issue: MergeIssue): MergeIssue => {
    Object.freeze(issue.path)
    return Object.freeze(issue)
  }

  // the issue goes to the frame on top of the stack (it belongs to that node's subtree) and to the call's list
  const record = (c: CallState, issue: MergeIssue) => {
    const top = c.stack[c.stack.length - 1]
    if (top) { (top.issues ??= []).push(issue) }
    c.issues.push(issue)
  }

  // de-duplication key: one issue per (code, node, keyword, ref) per call; branch issues also per branch index
  const issueKey = (issue: MergeIssue): string => {
    const at = issue.sourcePointer ?? `@${buildPointer(issue.path)}`
    const branch = issue.code === "branch-removed" || issue.code === "branch-kept-for-link" ? String(issue.path[issue.path.length - 1]) : ""
    return `${issue.code}\u0000${at}\u0000${issue.keyword ?? ""}\u0000${issue.ref ?? ""}\u0000${issue.reason ?? ""}\u0000${branch}`
  }

  const offer = (keys: Set<string>, issue: MergeIssue, key = issueKey(issue)) => {
    const sink = hasCallSink ? callSink : options.onIssue
    if (!sink || !atLevel(issue.severity, issueLevel) || keys.has(key)) { return }
    keys.add(key)
    sink(issue)
  }

  interface IssueDetails {
    message?: string
    keyword?: string
    values?: unknown[]
    ref?: string
    reason?: string
    path?: JsonPath                // instead of the location of `at`
    node?: unknown                 // the input node (default: the node on top of the stack)
    legacy?: boolean               // false: do not call the legacy callback of the code (a site that was silent)
  }

  /**
   * Raises an issue at `at`: calls the legacy callback of the code (onMergeError / onRefResolveError, with the legacy
   * message, path and values), records the issue for replay and offers it to the sink (level filter, de-duplication).
   */
  const emit = (c: CallState, code: MergeIssueCode, at: At | undefined, d: IssueDetails = {}) => {
    const meta = MERGE_ISSUES[code]
    const path = d.path ?? (at ? at.path : [])
    const message = d.message ?? ISSUE_MESSAGES[code] ?? meta.description
    const issue: MergeIssue = { code, severity: meta.severity, category: meta.category, message, path: [...path] }
    setPointer(issue, c.index, d.node ?? c.stack[c.stack.length - 1]?.value)
    if (d.keyword !== undefined) { issue.keyword = d.keyword }
    if (d.values !== undefined) { issue.values = d.values }
    if (d.ref !== undefined) { issue.ref = d.ref }
    if (d.reason !== undefined) { issue.reason = d.reason }
    freezeIssue(issue)
    record(c, issue)
    const key = issueKey(issue)
    // raised by an earlier round of the same merge (keep-unmerged fallback): delivered there already
    if (c.prior?.has(key)) { return }
    c.seen.add(key)
    if (d.legacy !== false) {
      if (meta.legacy === "merge") {
        onMergeError?.(message, path, (d.values ?? []) as any[])
      } else if (meta.legacy === "ref") {
        onRefResolveError?.(message, path, d.ref ?? "")
      }
    }
    offer(c.issueKeys, issue, key)
  }

  // an issue of a nested merge (a resolver's merger), its path relative to the node at `at`
  const forwardIssue = (c: CallState, at: At, issue: MergeIssue, legacy: boolean) => {
    const base = at.path
    const copy: MergeIssue = { ...issue, path: [...base, ...issue.path] }
    if (copy.sourcePointer === undefined || c.index.source === undefined) { delete copy.sourcePointer }
    freezeIssue(copy)
    record(c, copy)
    const key = issueKey(copy)
    if (c.prior?.has(key)) { return }
    c.seen.add(key)
    if (legacy && MERGE_ISSUES[issue.code].legacy === "merge") { onMergeError?.(ErrorMessage.mergeError(), base, (issue.values ?? []) as any[]) }
    offer(c.issueKeys, copy, key)
  }

  // the recorded issues of a reused output, at the location `at` of the node `node` that reuses it
  const replay = (c: CallState, rec: RecordedIssues | undefined, at: At, node: unknown) => {
    if (!rec || !rec.issues.length) { return }
    const base = at.path
    const sameSource = rec.source === c.index.source
    for (const issue of rec.issues) {
      const rel = issue.path.slice(rec.depth)
      const copy: MergeIssue = { ...issue, path: [...base, ...rel] }
      if (!rel.length) {
        setPointer(copy, c.index, node)
      } else if (!sameSource) {
        delete copy.sourcePointer
      } else if (activeSink()) {
        const pointer = pointerOfIssue(issue)
        if (pointer !== undefined) { copy.sourcePointer = pointer }
      } else {
        const pending = pendingPointers.get(issue)
        if (pending) { pendingPointers.set(copy, pending) }
      }
      freezeIssue(copy)
      record(c, copy)
      offer(c.issueKeys, copy)
    }
  }

  const replayOutput = (c: CallState, output: unknown, at: At, node: unknown) => {
    if (typeof output === "object" && output !== null) { replay(c, recorded.get(output), at, node) }
  }

  const indexes = new WeakMap<object, ResolutionIndex>()
  // rules -> memo (a memo never answers for other rules). Merged conjunctions are shared across documents, except
  // outputs holding a cycle `$ref` into their own document (`tainted`)
  let memos = new WeakMap<object, TupleMemo>()
  const tainted = new LazyWeakSet<object>()
  // outputs holding a pointer into their own call's output (a cycle re-entry to an output location, a site):
  // never reused by another call
  const localOwner = new LazyWeakMap<object, CallState>()
  // $ref nodes the merge emitted that are valid by construction (rule 3 / the keep-unmerged fallback does not look at them)
  const ownRefs = new LazyWeakSet<object>()

  // a finished output (memo entry, container cache) may be written into the current call's output
  const reusable = (c: CallState, output: unknown, source: unknown): boolean => {
    if (typeof output !== "object" || output === null || !tainted.has(output)) { return true }
    const owner = localOwner.get(output)
    return owner ? owner === c : source === c.index.source
  }
  // finished output of a `properties`-like container, per input container (for copies made by the groups)
  let containerOutput = new LazyWeakMap<object, { output: object, source: unknown, rules: unknown }>()
  // whole-document merge: rewritable nodes kept unmerged because a $ref of the output points through them
  let keepUnmerged: Set<object> | undefined
  const splitCache = new LazyWeakMap<object, SplitNode>()
  const refRestCache = new LazyWeakMap<object, Record<string, any> | null>()
  const inProgress = new Set<MemoEntry>()
  // $ref-inlined item -> its copy without identity keywords (stable, so memo keys stay stable), and back
  const identityFree = new LazyWeakMap<object, Record<string, any>>()
  const identityOrigin = new LazyWeakMap<object, object>()

  // refAnnotations (#222): $ref-inlined item -> its copy without identity keywords and without the inherited
  // annotations (stable, like identityFree)
  const dropInherited = inheritedKeyFilter(options.refAnnotations)
  const inheritedFree = new LazyWeakMap<object, Record<string, any>>()
  // allOf nodes made by distributing oneOf/anyOf siblings -> the branch they hold (its $ref target keeps its annotations)
  const distributedBranch = new LazyWeakMap<object, unknown>()

  // ---- source map (sourceMap: true) ----
  // merged output -> the values it is merged from (allOf items, $ref targets, the node's own content; copies made for
  // the merge are mapped back through identityOrigin / derivedFrom when read) and the call that merged it. Only the
  // outputs of merged nodes are recorded: every other output value is found below its parent's sources by key
  const sourceRecords = mapSources ? new LazyWeakMap<object, SourceRecord>() : undefined
  // object the merge made from parts of the input (a node's sibling content, a $ref's siblings, the rest of a node
  // whose oneOf/anyOf siblings are distributed, an intersection) -> the value (or the values) it was made from
  const derivedFrom = mapSources ? new LazyWeakMap<object, unknown>() : undefined
  // $ref target -> the $ref it was reached through (located by its pointer, without indexing the document)
  const refLinks = mapSources ? new LazyWeakMap<object, string>() : undefined
  // allOf member (a distributed oneOf / anyOf branch) -> the value whose member it is
  const memberLinks = mapSources ? new LazyWeakMap<object, MemberLink>() : undefined
  // the value of the current merge call (a part written in it is located in it)
  let callValue: unknown

  const linkMember = (member: unknown, parent: object, key: string, index: number) => {
    if (typeof member === "object" && member !== null && !memberLinks!.has(member)) { memberLinks!.set(member, { parent, key, index }) }
  }

  // keepSourceOrder: `{ allOf }` nodes the engine created -> where their members are written in the source, when that
  // is not the order of the members (which decides which value wins)
  const freshOrder = new LazyWeakMap<object, Placement[]>()
  // object -> position of each of its keys
  const keyPositions = new LazyWeakMap<object, Map<string, number>>()
  const positionIn = (source: object, key: string): number => {
    let positions = keyPositions.get(source)
    if (!positions) {
      positions = new Map()
      const keys = Object.keys(source)
      for (let i = 0; i < keys.length; i++) { positions.set(keys[i], i) }
      keyPositions.set(source, positions)
    }
    return positions.get(key) ?? LAST_POSITION
  }

  const withoutInherited = (item: Record<string, any>): Record<string, any> => {
    if (!dropInherited) { return withoutIdentity(item) }
    let cached = inheritedFree.get(item)
    if (cached) { return cached }
    const keys = Object.keys(item)
    if (!keys.some((key) => isIdentityKey(item, key) || dropInherited(key))) { return item }
    cached = {}
    for (const key of keys) {
      if (!isIdentityKey(item, key) && !dropInherited(key)) { safeSet(cached, key, item[key]) }
    }
    inheritedFree.set(item, cached)
    identityOrigin.set(cached, item)
    return cached
  }

  const withoutIdentity = (item: Record<string, any>): Record<string, any> => {
    let cached = identityFree.get(item)
    if (cached) { return cached }
    const keys = Object.keys(item)
    if (!keys.some((key) => isIdentityKey(item, key))) { return item }
    cached = {}
    for (const key of keys) {
      if (!isIdentityKey(item, key)) { safeSet(cached, key, item[key]) }
    }
    identityFree.set(item, cached)
    identityOrigin.set(cached, item)
    return cached
  }

  // number of object / array nodes of an input subtree: what one inlining of it copies at most (expansionBudget).
  // Iterative, cycle safe, memoized per target, counting stops just above the budget
  const weights = new LazyWeakMap<object, number>()
  const weightOf = (target: object): number => {
    let weight = weights.get(target)
    if (weight !== undefined) { return weight }
    weight = 0
    const seen = new Set<object>()
    const stack: object[] = [target]
    while (stack.length && weight <= settings.expansionBudget) {
      const node = stack.pop() as Record<string, unknown>
      if (seen.has(node)) { continue }
      seen.add(node)
      weight++
      for (const key of Object.keys(node)) {
        const child = node[key]
        if (typeof child === "object" && child !== null) { stack.push(child) }
      }
    }
    weights.set(target, weight)
    return weight
  }

  const reportBudget = (c: CallState, at: At, values: unknown[], ref?: string) => {
    emitOnce(c, "expansionBudget", "expansion-budget", at, { message: ErrorMessage.expansionBudgetExceeded(settings.expansionBudget), values, ref })
  }

  // the document refs are resolved against: options.source, a per-call override, or the root of the current clone
  let configuredSource: unknown = options.source
  let hasConfiguredSource = options.source !== undefined

  const indexFor = (document: unknown): ResolutionIndex => {
    if (!isPlainObject(document) && !Array.isArray(document)) { return createResolutionIndex(document) }
    let cached = indexes.get(document)
    if (!cached) {
      cached = createResolutionIndex(document)
      indexes.set(document, cached)
    }
    return cached
  }

  const memoFor = (rules: unknown): TupleMemo => {
    if (typeof rules !== "object" || rules === null) { return new TupleMemo() }
    let memo = memos.get(rules)
    if (!memo) {
      memo = new TupleMemo()
      memos.set(rules, memo)
    }
    return memo
  }

  const abortInProgress = () => {
    for (const entry of inProgress) { entry.aborted = true }
    inProgress.clear()
  }

  const newCall = (index: ResolutionIndex, rules: unknown): CallState => new CallState(index, memoFor(rules), settings.branchBudget, carry)


  // replaced by the state of a merge call when the clone pass visits the root
  let call: CallState = IDLE_CALL

  const split = (node: Record<string, any>): SplitNode => {
    let cached = splitCache.get(node)
    if (!cached) {
      cached = splitNode(node)
      splitCache.set(node, cached)
      if (mapSources && cached.hasSibling) { derivedFrom!.set(cached.sibling, node) }
    }
    return cached
  }

  // sibling content of a $ref node (null when the node is a bare $ref)
  const refRest = (node: Record<string, any>): Record<string, any> | null => {
    let cached = refRestCache.get(node)
    if (cached === undefined) {
      const rest: Record<string, any> = {}
      let hasRest = false
      for (const key of Object.keys(node)) {
        if (key === "$ref") { continue }
        safeSet(rest, key, node[key])
        hasRest = true
      }
      cached = hasRest ? rest : null
      refRestCache.set(node, cached)
      if (mapSources && cached) { derivedFrom!.set(cached, node) }
    }
    return cached
  }

  // resolves a $ref and follows ref -> ref chains (cycle safe)
  const resolveChain = (index: ResolutionIndex, $ref: string): ResolveResult => {
    const visited = new Set<string>()
    let ref = $ref
    for (;;) {
      if (visited.has(ref)) { return { ok: false, reason: "cycle" } }
      visited.add(ref)
      const resolved = index.resolve(ref)
      if (!resolved.ok || !isRefNode(resolved.target)) { return resolved }
      ref = resolved.target.$ref
    }
  }

  // limits are reported once per target / once per call
  const emitOnce = (c: CallState, token: unknown, code: MergeIssueCode, at: At, d: IssueDetails) => {
    if (c.reported.has(token)) { return }
    c.reported.add(token)
    emit(c, code, at, d)
  }

  // adds `counts` to a frame; the map is shared until the frame has to change it (copy on write)
  const addCounts = (frame: Frame | undefined, counts: Map<object, number>) => {
    if (!frame) { return }
    if (!frame.counts) {
      frame.counts = counts
      frame.sharedCounts = true
      return
    }
    if (frame.sharedCounts) {
      frame.counts = new Map(frame.counts)
      frame.sharedCounts = false
    }
    for (const [target, count] of counts) {
      frame.counts.set(target, (frame.counts.get(target) ?? 0) + count)
    }
  }

  // a finished output is about to be written again (shared): its inlined $ref targets count again;
  // returns false when a target would exceed maxRefExpansion (the caller then does not share)
  const share = (c: CallState, output: unknown, frame: Frame | undefined, at: At): boolean => {
    if (typeof output !== "object" || output === null) { return true }
    if (frame && tainted.has(output)) { frame.tainted = true }
    const counts = c.outputCounts.get(output)
    if (!counts) { return true }
    let weight = 0
    for (const [target, count] of counts) {
      if ((c.inlined.get(target) ?? 0) + count > settings.maxRefExpansion) {
        const pointer = c.index.pointerOf(target)
        const ref = pointer === undefined ? "(inline)" : `#${pointer}`
        emitOnce(c, target, "ref-expansion-limit", at, { message: ErrorMessage.refExpansionExceeded(ref, settings.maxRefExpansion), values: [target], ref })
        return false
      }
      weight += count * weightOf(target)
    }
    if (c.expanded + weight > settings.expansionBudget) {
      reportBudget(c, at, [])
      return false
    }
    c.expanded += weight
    for (const [target, count] of counts) {
      c.inlined.set(target, (c.inlined.get(target) ?? 0) + count)
    }
    addCounts(frame, counts)
    return true
  }

  // pops the frames of finished nodes: the parent of the visited node is the frame whose clone is `container`
  // (the state.node json-crawl hands to the children); no path is read (json-crawl builds paths lazily)
  const popFrames = (c: CallState, container: unknown) => {
    const { stack } = c
    while (stack.length) {
      const top = stack[stack.length - 1]
      if (top.holder[top.key] === container) { break }
      const frame = stack.pop() as Frame
      if (!frame.rewalk && !frame.fresh) { c.active.delete(frame.value) }
      const output = frame.holder[frame.key]
      if (!frame.rewalk && !frame.noMerge && !frame.fresh) { doneSet(c.done, frame.value, frame.rules, output) }
      // the inlining counts belong to the output instance the frame created; a frame that wrote an already finished
      // (shared) instance must not replace that instance's counts, or every reuse would count the chain again
      const owned = typeof output === "object" && output !== null && !c.finished.has(output)
      if (owned) { c.finished.add(output as object) }
      if (frame.counts) {
        if (owned) { c.outputCounts.set(output as object, frame.counts) }
        addCounts(stack[stack.length - 1], frame.counts)
      }
      if (frame.issues) {
        // the issues of the subtree belong to the output it created (replayed on reuse) and to the parent's subtree
        if (owned) { recorded.set(output as object, { source: c.index.source, depth: frame.depth, issues: frame.issues }) }
        const parent = stack[stack.length - 1]
        if (parent) { (parent.issues ??= []).push(...frame.issues) }
      }
      if (frame.site && !c.siteNodes.has(frame.value)) {
        // the copy that replaced a $ref (a $ref left in place — broken, limited, a cycle — is not a copy)
        c.siteNodes.set(frame.value, frame.site)
        if (typeof output === "object" && output !== null) {
          if (!hasOwn(output, "$ref") && !c.sites.has(output)) { c.sites.set(output, frame.site) }
        } else if (output !== undefined) {
          c.sitePositions.push({ holder: frame.holder, key: frame.key, site: frame.site })
        }
      }
      if (frame.tainted) {
        if (typeof output === "object" && output !== null) {
          tainted.add(output)
          if (c.wholeDocument) { localOwner.set(output, c) }
        }
        const parent = stack[stack.length - 1]
        if (parent) { parent.tainted = true }
      }
    }
  }

  // a node whose shape the merge rewrites (its members then no longer mean what they meant in the input): an own
  // allOf, a $ref with siblings under mergeRefSibling, a oneOf/anyOf with distributable siblings under
  // mergeCombinarySibling. Decided from the input alone, before the node is visited
  const isDistributable = (node: Record<string, any>): boolean => !!mergeCombinary && (isAnyOfNode(node) || isOneOfNode(node)) &&
    Object.keys(node).some((key) => !isCombinaryKey(key) && !CONTAINER_SIBLINGS.includes(key))
  // a node with oneOf / anyOf branches that dropFalseBranches / dedupeAnyOf may remove (branch indexes shift, or the
  // node becomes a contradiction)
  const isPrunable = (node: Record<string, any>): boolean =>
    (settings.dropFalseBranches && Array.isArray(node.oneOf) && node.oneOf.length > 0 && hasOwn(node, "oneOf")) ||
    ((settings.dropFalseBranches || settings.dedupeAnyOf) && Array.isArray(node.anyOf) && node.anyOf.length > 0 && hasOwn(node, "anyOf"))
  const isRewritable = (node: Record<string, any>): boolean => {
    if (Array.isArray(node.allOf) && hasOwn(node, "allOf")) { return true }
    if (mergeRefSibling && isRefNode(node) && refRest(node)) { return true }
    return isDistributable(node) || isPrunable(node)
  }

  // ---- fast path: subtrees that need no work ----

  // a node that the merge may change by itself under this merger's options (rules 1-5 of the fast path; conservative: rule
  // locations are not consulted, a node they would leave alone only costs the regular path)
  const nodeNeedsWork = (node: object): boolean => {
    if (Array.isArray(node)) { return false }
    const n = node as Record<string, any>
    if (hasOwn(n, "allOf")) { return true }
    if (mergeRefSibling && isRefNode(n) && refRest(n)) { return true }
    const oneOf = hasOwn(n, "oneOf") && Array.isArray(n.oneOf) ? n.oneOf as unknown[] : undefined
    const anyOf = hasOwn(n, "anyOf") && Array.isArray(n.anyOf) ? n.anyOf as unknown[] : undefined
    if (!oneOf && !anyOf) { return false }
    if (mergeCombinary && ((oneOf && anyOf) || Object.keys(n).some((key) => !isCombinaryKey(key) && !CONTAINER_SIBLINGS.includes(key)))) { return true }
    if (settings.dropFalseBranches && (oneOf?.some(isUnsatisfiable) || anyOf?.some(isUnsatisfiable))) { return true }
    return settings.dedupeAnyOf && !!anyOf && anyOf.length > 1 && dedupeValues(anyOf) !== anyOf
  }

  // input node -> its scan record: the subtree info (DIRTY when it needs work, or a cycle: the clone must write cycle
  // $refs; else (height << 1) | (1 when it holds a $ref)) and, for a clean node, its copy, built by the scan bottom-up
  // and shared by every call of the merger (one output instance per input instance). Inputs must not change
  // while the merger is in use
  interface ScanRecord {
    node: Record<string | number, unknown>
    keys: string[] | undefined
    length: number
    i: number
    info: number                                // DIRTY or (height << 1) | ref bit
    copy: Record<string | number, unknown> | undefined
    key: string | number                        // the key of the child being scanned
    open: boolean                               // on the scan path: a child that meets it is a cycle
  }
  const scanned = new WeakMap<object, ScanRecord>()
  const scanInfo = (node: object): number | undefined => scanned.get(node)?.info

  const hasRefKey = (node: object): boolean => !Array.isArray(node) && typeof (node as Record<string, unknown>).$ref === "string"

  // the scan stack, shared by every scan of the merger (a scan never starts another one)
  const scanStack: ScanRecord[] = []

  const scanEnter = (node: object): void => {
    const keys = Array.isArray(node) ? undefined : Object.keys(node)
    const dirty = nodeNeedsWork(node)
    const record: ScanRecord = {
      node: node as Record<string | number, unknown>,
      keys,
      length: keys ? keys.length : (node as unknown[]).length,
      i: 0,
      info: dirty ? DIRTY : hasRefKey(node) ? 1 : 0,
      copy: dirty ? undefined : newContainer(node),
      key: 0,
      open: true,
    }
    scanned.set(node, record)
    scanStack.push(record)
  }

  // a finished child of `record`: its height and ref bit count, its copy is written under `key`
  const scanAdopt = (record: ScanRecord, key: string | number, info: number, copy: object | undefined): void => {
    if (record.info === DIRTY) { return }
    if (info === DIRTY) {
      record.info = DIRTY
      record.copy = undefined
      return
    }
    record.info = (Math.max(record.info >> 1, (info >> 1) + 1) << 1) | (record.info & 1) | (info & 1)
    safeSet(record.copy!, key, copy)
  }

  /**
   * One iterative post-order pass, memoized per node: decides which subtrees are clean and copies them (own
   * enumerable string keys, `__proto__` as data, holes kept). A node is left as soon as it turns out to need work: its
   * remaining children are scanned when the regular path visits them.
   */
  const scan = (root: object): number => {
    const known = scanned.get(root)
    if (known !== undefined) { return known.info }
    const stack = scanStack
    const base = stack.length
    scanEnter(root)
    let result = DIRTY
    while (stack.length > base) {
      const top = stack[stack.length - 1]
      if (top.info !== DIRTY && top.i < top.length) {
        let key: string | number
        if (top.keys) {
          key = top.keys[top.i++]
        } else {
          key = top.i++
          if (!(key in top.node)) { continue }
        }
        const child = top.node[key]
        if (typeof child !== "object" || child === null) {
          safeSet(top.copy!, key, child)
          continue
        }
        const entry = scanned.get(child)
        if (entry === undefined) {
          top.key = key
          scanEnter(child)
        } else if (entry.open) {
          scanAdopt(top, key, DIRTY, undefined)
        } else {
          scanAdopt(top, key, entry.info, entry.copy)
        }
        continue
      }
      stack.pop()
      top.open = false
      top.keys = undefined
      if (stack.length > base) {
        const parent = stack[stack.length - 1]
        scanAdopt(parent, parent.key, top.info, top.copy)
      } else {
        result = top.info
      }
    }
    return result
  }

  // height of a clean subtree (0 for a container of primitives), DIRTY when it needs work
  const subtreeHeight = (node: object): number => {
    const info = scan(node)
    return info === DIRTY ? DIRTY : info >> 1
  }

  // a container of the same kind as `value` (array length kept: holes stay holes)
  const newContainer = (value: object): Record<string | number, unknown> =>
    (Array.isArray(value) ? new Array(value.length) : {}) as Record<string | number, unknown>

  /**
   * Rule 6, whole-document merges only: a clean subtree holding a $ref whose pointer runs through a node the merge
   * rewrites must take the regular path (the link rules replace that $ref). Walks only into subtrees that hold a $ref; verified
   * nodes are remembered per call, the nodes on the path to an owned $ref are marked unclean for the call.
   */
  const refsKeepMeaning = (c: CallState, root: object): boolean => {
    interface WalkFrame { node: Record<string | number, unknown>, keys: (string | number)[], i: number }
    const children = (node: object): (string | number)[] => Array.isArray(node) ? node.map((_, i) => i) : Object.keys(node)
    const stack: WalkFrame[] = []
    const enter = (node: object): boolean => {
      if (hasRefKey(node) && ownersOf(c, (node as Record<string, string>).$ref).length) {
        c.unclean.add(node)
        for (const frame of stack) { c.unclean.add(frame.node) }
        return false
      }
      stack.push({ node: node as Record<string | number, unknown>, keys: children(node), i: 0 })
      return true
    }
    if (!enter(root)) { return false }
    while (stack.length) {
      const top = stack[stack.length - 1]
      if (top.i >= top.keys.length) {
        stack.pop()
        c.verified.add(top.node)
        continue
      }
      const child = top.node[top.keys[top.i++]]
      if (typeof child !== "object" || child === null || c.verified.has(child) || !((scanInfo(child) ?? 0) & 1)) { continue }
      if (c.unclean.has(child) || !enter(child)) {
        for (const frame of stack) { c.unclean.add(frame.node) }
        return false
      }
    }
    return true
  }

  // the shared copy of a clean subtree, or undefined when a whole-document $ref inside it needs the regular path
  const cleanCopy = (c: CallState, root: object): object | undefined => {
    if (c.wholeDocument && ((scanInfo(root) ?? 0) & 1) && !c.verified.has(root) && !refsKeepMeaning(c, root)) { return undefined }
    return scanned.get(root)?.copy
  }

  // the merge can change `value` (or report about it): the fast-path rules on the input, and the depth limit
  const needsMerge = (value: unknown): boolean => {
    if (typeof value !== "object" || value === null) { return false }
    const height = subtreeHeight(value)
    // a whole-document $ref can only run through a rewritten node when some node of the document needs work
    return height === DIRTY || height > settings.maxDepth
  }

  // the rewritable nodes a local $ref pointer runs through (`#/definitions/A/properties/x` -> A when A has an allOf;
  // `#/definitions/A/allOf/0` -> A), walked in the call's source like the resolution index does (intermediate $refs
  // are followed). The target itself is not "run through", nor are container members (UNAFFECTED_MEMBERS). Empty
  // for external refs, anchors and pointers that do not resolve (memoized per call)
  const ownersOf = (c: CallState, ref: string): object[] => {
    let owners = c.owners.get(ref)
    if (owners) { return owners }
    owners = []
    const { filePath, pointer, jsonPath } = parseRef(ref)
    if (!filePath && jsonPath.length && !isAnchorPointer(pointer)) {
      let value: unknown = c.index.source
      const followed = new Set<object>()
      let i = 0
      while (i < jsonPath.length) {
        const segment = jsonPath[i]
        if (Array.isArray(value)) {
          const at = Number(segment)
          if (segment === "" || !Number.isInteger(at) || at < 0 || at >= value.length) { break }
          value = value[at]
          i++
          continue
        }
        if (!isPlainObject(value)) { break }
        // a node whose subtree needs no work is copied as it is: pointers through it keep their meaning (P1)
        if (!UNAFFECTED_MEMBERS.has(segment) && isRewritable(value) && subtreeHeight(value) === DIRTY && !owners.includes(value)) { owners.push(value) }
        if (hasOwn(value, segment)) {
          value = value[segment]
          i++
          continue
        }
        // intermediate $ref: the remaining segments apply to its target
        if (!isRefNode(value) || followed.has(value)) { break }
        followed.add(value)
        const resolved = c.index.resolve(value.$ref)
        if (!resolved.ok) { break }
        value = resolved.target
      }
      // a pointer that does not resolve is a broken ref: nothing runs through
      if (i < jsonPath.length) { owners = [] }
    }
    if (c.owners.size > 10_000) { c.owners.clear() }
    c.owners.set(ref, owners)
    return owners
  }

  // pointer to the output location of `frame` (whole-document merge: the merged value written there means what the
  // input node of the frame means, so a pointer to it is valid and keeps its meaning by construction)
  const outputRef = (frame: Frame): Record<string, string> => {
    const ref = { $ref: `#${buildPointer(frame.at.path)}` }
    ownRefs.add(ref)
    return ref
  }

  // the placeholder written where an object being cloned higher up the path is met again: a $ref to the source location
  // of the node; when that pointer runs through a node the merge rewrites (it would dangle or mean the merged
  // value), a whole-document merge points to the output location of the frame being re-entered instead
  const cycleRef = (c: CallState, node: object, at: At): unknown => {
    const pointer = c.index.pointerOf(node)
    const frame = c.active.get(node)
    if (pointer !== undefined) {
      const ref = `#${pointer}`
      if (!ownersOf(c, ref).length) { return { $ref: ref } }
      if (c.wholeDocument && frame) { return outputRef(frame) }
      c.ownerRefs = true
      return { $ref: ref }
    }
    emit(c, "cyclic-value", at, { message: ErrorMessage.cyclicValue(), values: [] })
    return {}
  }

  // the location in the merged output that matches a pointer of the input: every `allOf/<i>` step of a node with an
  // own allOf is removed (its members are merged into the node), e.g. `#/A/allOf/1/properties/id` -> `#/A/properties/id`.
  // The pointer is walked in the call's source like ownersOf (intermediate $refs followed); `pointer` is undefined when
  // nothing was removed, `direct` is false when an intermediate $ref was followed
  const matchingRef = (c: CallState, ref: string): { pointer?: string, direct: boolean } => {
    const { jsonPath } = parseRef(ref)
    const out: string[] = []
    let value: unknown = c.index.source
    const followed = new Set<object>()
    let changed = false
    let i = 0
    while (i < jsonPath.length) {
      const segment = jsonPath[i]
      if (Array.isArray(value)) {
        value = value[Number(segment)]
        out.push(segment)
        i++
        continue
      }
      if (!isPlainObject(value)) { return { direct: false } }
      if (segment === "allOf" && Array.isArray(value.allOf) && hasOwn(value, "allOf") && i + 1 < jsonPath.length) {
        value = value.allOf[Number(jsonPath[i + 1])]
        changed = true
        i += 2
        continue
      }
      if (hasOwn(value, segment)) {
        value = value[segment]
        out.push(segment)
        i++
        continue
      }
      if (!isRefNode(value) || followed.has(value)) { return { direct: false } }
      followed.add(value)
      const resolved = c.index.resolve(value.$ref)
      if (!resolved.ok) { return { direct: false } }
      value = resolved.target
    }
    return { pointer: changed ? `#${buildPointer(out)}` : undefined, direct: !followed.size }
  }

  // locations of the merged output that may hold the original target of a $ref, in order of preference: the
  // pointer itself; its matching location (when reached without intermediate $refs); the matching location of the
  // target's own place in the source (e.g. `#/Pet/allOf/0/properties/id` with `allOf/0: { $ref: Base }` ->
  // `#/Base/properties/id`); the matching location through intermediate $refs
  const linkCandidates = (c: CallState, ref: string, target: unknown): string[] => {
    const candidates = [ref]
    const add = (candidate: string | undefined) => { if (candidate && !candidates.includes(candidate)) { candidates.push(candidate) } }
    const matching = matchingRef(c, ref)
    if (matching.direct) { add(matching.pointer) }
    const at = typeof target === "object" && target !== null ? c.index.pointerOf(target) : undefined
    if (at !== undefined) {
      const own = `#${at}`
      add(matchingRef(c, own).pointer ?? own)
    }
    add(matching.pointer)
    return candidates
  }

  // a contradiction keeps the node's container siblings (definitions, $defs, $id, …) that refs may point into
  const contradiction = (sibling: Record<string, any> | undefined): unknown => {
    if (!sibling) { return unsatisfiable() }
    let result: Record<string, any> | undefined
    for (const key of CONTAINER_SIBLINGS) {
      if (!hasOwn(sibling, key) || (key === "id" && typeof sibling.id !== "string")) { continue }
      result ??= { allOf: [unsatisfiable()] }
      safeSet(result, key, sibling[key])
    }
    return result ?? unsatisfiable()
  }

  // the simplifications of a merged node, run when its subtree is finished (the children are final): impossible
  // oneOf/anyOf branches removed (dropFalseBranches), identical anyOf branches once (dedupeAnyOf), the opt-in
  // `simplify` rules. A node that turns out to be a contradiction is written as one (container siblings kept).
  // `report` is the node's contradiction report (silent inside a oneOf/anyOf branch)
  const simplifyMerged = (c: CallState, frame: Frame, holder: Record<string | number, unknown>, key: string | number, rules: MergeRules, report?: (values: unknown[], message?: string, hint?: IssueHint) => void, merged = true) => {
    const out = holder[key]
    if (!isPlainObject(out)) { return }
    if (!merged && keepUnmerged?.has(frame.value)) { return }
    // the children's outputs are recorded (done memo, taint) before the node is rewritten
    popFrames(c, out)
    let conflict: unknown[] | undefined
    for (const combinaryKey of ["oneOf", "anyOf"] as const) {
      const branches = out[combinaryKey]
      if (!Array.isArray(branches) || !branches.length || !hasOwn(out, combinaryKey) || !(rules as Record<string, unknown>)[`/${combinaryKey}`]) { continue }
      let next: unknown[] = branches
      if (settings.dropFalseBranches) { next = next.filter((branch) => !isUnsatisfiable(branch)) }
      // A ∨ A ≡ A (never for oneOf: oneOf [A, A, B] ≡ ¬A ∧ B)
      if (combinaryKey === "anyOf" && settings.dedupeAnyOf) { next = dedupeValues(next) }
      if (next.length === branches.length) { continue }
      if (!next.length) {
        // every branch impossible: the node is a contradiction (already reported by the branch array when the merge
        // made the branches impossible)
        conflict = []
        break
      }
      // the input branches (for the issues): the node's own when the merge kept their positions
      const input = isPlainObject(frame.value) && Array.isArray(frame.value[combinaryKey]) && frame.value[combinaryKey].length === branches.length
        ? frame.value[combinaryKey] as unknown[]
        : branches
      const impossible = (code: MergeIssueCode) => {
        if (!settings.dropFalseBranches) { return }
        for (let i = 0; i < branches.length; i++) {
          if (!isUnsatisfiable(branches[i])) { continue }
          emit(c, code, frame.at, { path: [...frame.at.path, combinaryKey, i], keyword: combinaryKey, values: [input[i]], node: frame.value })
        }
      }
      // a branch holding a pointer target of this call's output (a cycle re-entry, a copy) keeps its index
      let first = 0
      while (branches[first] === next[first]) { first++ }
      if (branches.slice(first).some((branch) => typeof branch === "object" && branch !== null && tainted.has(branch))) {
        impossible("branch-kept-for-link")
        continue
      }
      // decision C: an impossible branch is removed and reported (duplicates are a rule-defined outcome, not issues)
      impossible("branch-removed")
      // where every branch went: a kept branch to its new index, a duplicate anyOf branch to the equal one kept
      const moved = branches.map((branch) => {
        const at = next.indexOf(branch)
        if (at >= 0 || isUnsatisfiable(branch)) { return at >= 0 ? at : undefined }
        const equal = next.findIndex((kept) => deepEqual(kept, branch))
        return equal >= 0 ? equal : undefined
      })
      const shifts = c.shifts.get(out) ?? {}
      shifts[combinaryKey] = moved
      c.shifts.set(out, shifts)
      safeSet(out, combinaryKey, next)
      c.rewritten.add(frame.value)
    }
    if (conflict) { c.rewritten.add(frame.value) }
    if (!conflict && merged && settings.simplify) {
      conflict = simplifySchema(out, rules as Record<string, any>, settings.simplify, isUnsatisfiable)
      if (conflict) { report?.(conflict, undefined, { code: "unsatisfiable", reason: "simplify" }) }
    }
    // a contradiction replaces the node's subtree: not when that subtree holds pointer targets of the call's output
    if (conflict && !frame.tainted) { safeSet(holder, key, contradiction(out)) }
  }

  // a node that is not merged: only its impossible / duplicate oneOf/anyOf branches are removed (when it has any)
  const pruneOnly = (c: CallState, frame: Frame, node: Record<string, any>, holder: Record<string | number, unknown>, key: string | number, rules: MergeRules) => {
    if (!isPrunable(node) || keepUnmerged?.has(node)) { return undefined }
    return { exitHook: () => simplifyMerged(c, frame, holder, key, rules, undefined, false) }
  }

  // combinations a oneOf/anyOf sibling distribution creates: branches × the combinary members in the pushed-down rest
  const distributionCost = (node: Record<string, any>, combinaryKey: "anyOf" | "oneOf", rule: MergeRule): number => {
    const siblingKeys = rule.sibling ?? []
    let members = 0
    for (const key of Object.keys(node)) {
      if (key === combinaryKey || siblingKeys.includes(key) || !isCombinaryKey(key)) { continue }
      if (Array.isArray(node[key])) { members += node[key].length }
    }
    return members ? node[combinaryKey].length * members : 0
  }

  const distribute = (c: CallState, node: Record<string, any>, combinaryKey: "anyOf" | "oneOf", rule: MergeRule, at: At): unknown => {
    const cost = distributionCost(node, combinaryKey, rule)
    if (cost) {
      if (cost > c.budget.remaining) {
        emit(c, "branch-budget", at, { message: ErrorMessage.branchBudgetExceeded(cost, settings.branchBudget), values: [node[combinaryKey]], keyword: combinaryKey })
        return node
      }
      c.budget.remaining -= cost
    }
    const result = mergeCombinarySibling(node as any, combinaryKey, rule)
    if (keepSourceOrder && result !== node) {
      // each branch is `{ allOf: [sibling content, branch] }`: in source order the branch comes where the node writes
      // its oneOf/anyOf, the sibling content keys where the node writes them
      const at = positionIn(node, combinaryKey)
      const branches = (result as Record<string, any>)[combinaryKey] as object[]
      for (const branch of branches) { freshOrder.set(branch, [node, at]) }
    }
    if (mapSources && result !== node) {
      // every branch is `{ allOf: [the node without its oneOf/anyOf, branch] }`
      const branches = (result as Record<string, any>)[combinaryKey] as { allOf: unknown[] }[]
      for (let i = 0; i < branches.length; i++) {
        const { allOf } = branches[i]
        // the branch wrapper stands for its parts (found from them, not by a search of the documents)
        derivedFrom!.set(branches[i], allOf)
        if (isPlainObject(allOf[0])) { derivedFrom!.set(allOf[0], node) }
        linkMember(allOf[allOf.length - 1], node, combinaryKey, i)
      }
    }
    if (dropInherited && result !== node) {
      // the branch keeps the annotations of its $ref target (doc viewers label branches by them, #222)
      for (const branch of (result as Record<string, any>)[combinaryKey] as { allOf: unknown[] }[]) {
        distributedBranch.set(branch, branch.allOf[branch.allOf.length - 1])
      }
    }
    return result
  }

  // keepSourceOrder: every key of the collected items in the order the source writes them: the parts are walked in
  // source order, each part's keys and inner parts by key position. Iterative (long $ref / allOf chains)
  const writtenOrder = (root: OrderPart, items: unknown[]): { written: Written[], interleaved: boolean } => {
    type Slot = { at: number, sub: number, index: number, key: string, part?: OrderPart }
    let interleaved = false
    const slotsOf = (part: OrderPart): Slot[] => {
      const slots: Slot[] = []
      for (const { index, source } of part.items) {
        const item = items[index]
        if (!isPlainObject(item)) { continue }
        if (source) { interleaved = true }
        const keys = Object.keys(item)
        for (let k = 0; k < keys.length; k++) {
          slots.push({ at: source ? positionIn(source, keys[k]) : k, sub: -1, index, key: keys[k] })
        }
      }
      for (const { at, sub, part: inner } of part.parts) { slots.push({ at, sub, index: -1, key: "", part: inner }) }
      return slots.sort((a, b) => a.at - b.at || a.sub - b.sub)
    }
    const written: Written[] = []
    const stack: { slots: Slot[], next: number }[] = [{ slots: slotsOf(root), next: 0 }]
    while (stack.length) {
      const top = stack[stack.length - 1]
      if (top.next === top.slots.length) {
        stack.pop()
        continue
      }
      const slot = top.slots[top.next++]
      if (slot.part) {
        stack.push({ slots: slotsOf(slot.part), next: 0 })
      } else {
        written.push({ index: slot.index, key: slot.key })
      }
    }
    return { written, interleaved }
  }

  // keepSourceOrder: the items in the order they are first written in the source, or undefined when that is their order
  const inWrittenOrder = <T>(items: T[], written: Written[]): T[] | undefined => {
    const order: number[] = []
    const placed = new Set<number>()
    for (const { index } of written) {
      if (!placed.has(index)) {
        placed.add(index)
        order.push(index)
      }
    }
    for (let i = 0; i < items.length; i++) {
      if (!placed.has(i)) { order.push(i) }
    }
    return order.some((index, i) => index !== i) ? order.map((index) => items[index]) : undefined
  }

  // keepSourceOrder: the merged node with its keys, the members of its merged maps (`properties`, `$defs`, ...) and of
  // its `required` / `enum` in the order they are first written in the source. Which value wins is already decided (by
  // the order of the items). The `{ allOf }` nodes the merge created for its schema-valued keys get the source order of
  // their members, so that their merge follows it too.
  // `simple`: the items are in source order and none is placed among the parts of another object
  const inSourceOrder = (c: CallState, merged: Record<string, any>, items: Record<string, any>[], written: Written[], simple: boolean): Record<string, any> => {
    if (simple) {
      // every item is placed after the previous one: the merged maps, required / enum and the members of the created
      // nodes already follow the source, only the keys of the node may not (keyword groups set their keys first)
      return keysInOrder(merged, items.filter(isPlainObject), MAX_ORDER_DEPTH)
    }

    // key -> its values in source order (the key's order is its first appearance)
    const byKey = new Map<string, unknown[]>()
    for (const { index, key } of written) {
      let values = byKey.get(key)
      if (!values) { byKey.set(key, values = []) }
      values.push(items[index][key])
    }
    const valuesOf = (key: string): unknown[] => byKey.get(key) ?? []

    // input value -> its first place in `written` (values of the items' keys and their members)
    let places: Map<object, number> | undefined
    const placeOf = (value: unknown): number => {
      if (!places) {
        places = new Map()
        for (let n = 0; n < written.length; n++) {
          const value = items[written[n].index][written[n].key]
          if (typeof value !== "object" || value === null) { continue }
          if (!places.has(value)) { places.set(value, n) }
          for (const member of Array.isArray(value) ? value : isPlainObject(value) ? Object.values(value) : []) {
            if (typeof member === "object" && member !== null && !places.has(member)) { places.set(member, n) }
          }
        }
      }
      return typeof value === "object" && value !== null ? places.get(value) ?? LAST_POSITION : LAST_POSITION
    }
    // an engine-made `{ allOf }` node: the source order of its members, when it is not their order
    const placeMembers = (node: unknown) => {
      if (!isPlainObject(node) || !c.fresh.has(node) || !Array.isArray(node.allOf)) { return }
      const at = node.allOf.map(placeOf)
      if (at.every((place, i) => !i || at[i - 1] <= place)) { return }
      freshOrder.set(node, at)
    }

    let changed = false
    const values: Record<string, unknown> = {}
    for (const key of Object.keys(merged)) {
      let value = merged[key]
      if (Array.isArray(value)) {
        if (key === "required" || key === "enum") {
          value = membersInOrder(value, valuesOf(key).filter(Array.isArray))
        } else {
          for (const member of value) { placeMembers(member) }
        }
      } else if (isPlainObject(value)) {
        if (c.fresh.has(value)) {
          placeMembers(value)
        } else {
          // a map merged from several items (a value of one item is kept as it is)
          const maps = valuesOf(key).filter(isPlainObject)
          if (maps.length > 1 && !maps.includes(value)) { value = keysInOrder(value, maps) }
          for (const member of Object.values(value)) { placeMembers(member) }
        }
      }
      if (value !== merged[key]) { changed = true }
      safeSet(values, key, value)
    }

    // the keys of the node in order of first appearance; keys the merge made (kept `allOf` parts) come last
    const first = new Map<string, number>()
    for (const key of byKey.keys()) { first.set(key, first.size) }
    const keys = Object.keys(merged)
    const sorted = [...keys].sort((a, b) => (first.get(a) ?? LAST_POSITION) - (first.get(b) ?? LAST_POSITION))
    if (!changed && sorted.every((key, i) => key === keys[i])) { return merged }
    const result: Record<string, any> = {}
    for (const key of sorted) { safeSet(result, key, values[key]) }
    return result
  }

  // expands the allOf items of `node`: $ref items are replaced from the index, nested allOf is flattened,
  // `true` and empty schemas are dropped, `false` is kept, duplicates and the node itself are skipped.
  // Iterative. Items carrying their own unevaluated* are kept whole as fragments.
  // `ownItem`: an item whose $ref target is read as the node's own content (true: every item, a copy; an object:
  // that item, the branch of a distributed oneOf/anyOf), whose annotations refAnnotations keeps
  // `order` (keepSourceOrder): where `items` and the sibling content are written in the node
  const collectItems = (c: CallState, items: unknown[], node: object, sibling?: Record<string, any>, ownItem?: unknown, order?: ItemsOrder): Collected => {
    const seen = new Set<object>([node])
    const out: any[] = []
    // keepSourceOrder: the parts of the node in source order, built while collecting (the merged node is the root)
    const root: OrderPart | undefined = order ? { items: [], parts: [] } : undefined
    const broken: Collected["broken"] = []
    const unevaluated: object[] = []
    const fragments: object[] = []
    const targets: InlinedTarget[] = []
    const malformed: unknown[] = []
    const unmergeable: Collected["unmergeable"] = []
    const work: Work[] = []
    let limited: Collected["limited"]

    // weight of the targets collected so far (committed only when the node is merged)
    let pending = 0
    // a $ref target is inlined once more; stops collecting when it is already inlined maxRefExpansion times or the
    // call's expansion budget would be exceeded
    const inline = (target: object, ref: string): boolean => {
      const overTarget = (c.inlined.get(target) ?? 0) + 1 > settings.maxRefExpansion
      const weight = overTarget ? 0 : weightOf(target)
      if (overTarget || c.expanded + pending + weight > settings.expansionBudget) {
        limited = { target, ref, budget: !overTarget }
        work.length = 0
        return false
      }
      pending += weight
      targets.push({ target, ref })
      return true
    }

    const run = () => {
      while (work.length) {
        const { item, nodeLevel, chain, origin, via, inlined, inherited, resolution, place, src } = work.pop() as Work
        if (item === false) {
          if (place) { place.items.push({ index: out.length, source: undefined }) }
          out.push(false)
          continue
        }
        if (!isPlainObject(item)) {
          if (item !== true && item !== undefined) { malformed.push(item) }
          continue
        }
        if (seen.has(item)) { continue }
        seen.add(item)

        if (!nodeLevel && hasUnevaluated(item)) {
          fragments.push(origin ? { $ref: origin.$ref } : item)
          unevaluated.push(item)
          continue
        }

        if (hasOwn(item, "$ref") && !isRefNode(item)) {
          // an empty or non-string $ref cannot be resolved: a broken ref, the node is kept
          broken.push({ ref: typeof item.$ref === "string" ? item.$ref : String(item.$ref), code: "broken-ref" })
          if (place) { place.items.push({ index: out.length, source: undefined }) }
          out.push(origin ?? item)
          continue
        }

        if (isRefNode(item)) {
          const resolved = c.index.resolve(item.$ref)
          let target = resolved.ok ? resolved.target : undefined
          // a ref -> ref chain that comes back to one of its own refs is a cycle
          if (!resolved.ok || target === item || (isRefNode(target) && chain?.has(target))) {
            const code = resolved.ok || resolved.reason === "cycle" ? "ref-cycle" : resolved.reason === "external" ? "external-ref" : "broken-ref"
            broken.push({ ref: item.$ref, code })
            if (place) { place.items.push({ index: out.length, source: undefined }) }
            out.push(origin ?? item)
              continue
          }
          if (c.asyncApi3) {
            // AsyncAPI 3.x Multi Format Schema Object: the inner schema of an AsyncAPI / JSON Schema format is inlined,
            // any other format keeps the $ref as an allOf fragment and is reported
            const unwrapped = unwrapSchemaFormat(target)
            if (!unwrapped.ok) {
              // the same wrapper reached twice is kept and reported once
              if (seen.has(target as object)) { continue }
              seen.add(target as object)
              fragments.push({ $ref: (origin ?? item).$ref })
              unmergeable.push({ message: unwrapped.message, ref: (origin ?? item).$ref })
              const rest = refRest(item)
              if (rest) { work.push({ item: rest, nodeLevel, inlined, inherited, place, src: place ? src ?? item : undefined }) }
              continue
            }
            target = unwrapped.schema
          }
          const rest = refRest(item)
          // keepSourceOrder: the sibling content stays in the item's part (its keys are placed by the item's key order),
          // the target is a part written where the item writes its $ref
          if (rest) { work.push({ item: rest, nodeLevel, inlined, inherited, place, src: place ? src ?? item : undefined }) }
          const followed = chain ?? new Set<object>()
          followed.add(item)
          const targetPlace = place ? partOf(place, positionIn(src ?? item, "$ref"), 0) : undefined
          work.push({ item: target, nodeLevel: false, chain: followed, origin: origin ?? (item as RefOrigin), via: item.$ref, inlined: true, inherited: resolution ? inherited : true, resolution, place: targetPlace })
          if (mapSources && typeof target === "object" && target !== null) { refLinks!.set(target, item.$ref) }
          continue
        }

        if (hasOwn(item, "allOf")) {
          if (via && !inline(item, via)) { break }
          const parts = split(item)
          if (!parts.allOf) { malformed.push(item.allOf) }
          if (parts.hasSibling) { work.push({ item: parts.sibling, nodeLevel, inlined, inherited, place, src: place ? src ?? item : undefined }) }
          if (parts.allOf) {
            // the components of a oneOf/anyOf product branch are branches themselves: a $ref component keeps its target's
            // annotations
            const components = productBranches.has(item) || undefined
            // keepSourceOrder: the members are placed where the item writes its allOf (or in the source order of an
            // engine-made node)
            const nested = place ? freshOrder.get(item) : undefined
            const at = place && !nested ? positionIn(src ?? item, "allOf") : 0
            for (let i = parts.allOf.length - 1; i >= 0; i--) {
              const member = place ? placed(place, nested ? nested[i] : at, i) : undefined
              work.push({ item: parts.allOf[i], nodeLevel: false, inlined, inherited, resolution: components, place: member?.place, src: member?.src })
              if (mapSources) { linkMember(parts.allOf[i], item, "allOf", i) }
            }
          }
          continue
        }

        let empty = true
        for (const _key in item) {
          empty = false
          break
        }
        if (empty || (via && !inline(item, via))) { continue }
        if (place) { place.items.push({ index: out.length, source: src }) }
        out.push(inherited ? withoutInherited(item) : inlined ? withoutIdentity(item) : item)
      }
    }

    // the members of a written allOf are found below the node (those of an engine-made one are found by themselves)
    const written = mapSources && !c.fresh.has(node) && hasOwn(node, "allOf")
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]
      const member = root ? placed(root, order!.placements[i], i) : undefined
      work.push({ item, nodeLevel: false, resolution: ownItem === true || (ownItem !== undefined && ownItem === item), place: member?.place, src: member?.src })
      if (written) { linkMember(item, node, "allOf", i) }
    }
    run()
    const withoutSibling = out.length
    // the sibling content is one more item (a $ref sibling is resolved like any other item)
    if (sibling && !limited) {
      work.push({ item: sibling, nodeLevel: true, place: root, src: order?.sibling })
      run()
    }
    return { items: out, broken, unevaluated, withoutSibling, fragments, targets, malformed, unmergeable, limited, source: undefined, ...(root && writtenOrder(root, out)) }
  }

  const commitTargets = (c: CallState, frame: Frame, targets: InlinedTarget[]) => {
    if (!targets.length) { return }
    if (!frame.counts || frame.sharedCounts) {
      frame.counts = new Map(frame.counts ?? [])
      frame.sharedCounts = false
    }
    for (const { target } of targets) {
      c.expanded += weightOf(target)
      c.inlined.set(target, (c.inlined.get(target) ?? 0) + 1)
      frame.counts.set(target, (frame.counts.get(target) ?? 0) + 1)
    }
  }

  const visit: SyncCloneHook<{}> = (ctx) => {
    const { value, key, rules, state } = ctx
    if (key === undefined) {
      // a new clone run starts: finish the previous run (raw hook usage), pick the resolution index and forget memo
      // entries left by an interrupted run
      if (!inProgress.size) { popFrames(call, FLUSH) }
      abortInProgress()
      call = newCall(indexFor(hasConfiguredSource ? configuredSource : value), rules)
      call.wholeDocument = !hasConfiguredSource || configuredSource === value
    }
    const c = call
    if (c.stack.length) { popFrames(c, state.node) }

    if (typeof value !== "object" || value === null) { return }

    const nodeKey = cloneKey(key)
    const parent = c.stack.length ? c.stack[c.stack.length - 1] : undefined
    const depth = parent ? parent.depth + 1 : 0
    let rewalk = false
    let forceNoMerge = false
    // an `{ allOf }` node created by this call's merges: met once, not part of the input
    const fresh = c.fresh.has(value)
    let done: unknown

    if (fresh) {
      // nothing to look up: it cannot be on the current path or finished before
    } else if (c.active.has(value)) {
      // cycle re-entry: a schema becomes a $ref to its source location; a container (properties map, …) is
      // cloned again, its members then meet the cycle themselves
      if (Array.isArray(value) || !rules || isAllOfMergeRule(rules)) {
        if (parent) { parent.tainted = true }
        safeSet(state.node, nodeKey, cycleRef(c, value, ctx))
        return { done: true }
      }
      rewalk = true
    } else if ((done = doneGet(c.done, value, rules)) !== NOT_DONE) {
      const output = done
      if (share(c, output, parent, ctx)) {
        replayOutput(c, output, ctx, value)
        safeSet(state.node, nodeKey, output)
        // the same $ref node met again: another position of its (non-object) copy
        const site = c.siteNodes.get(value)
        if (site && (typeof output !== "object" || output === null)) { c.sitePositions.push({ holder: state.node, key: nodeKey, site }) }
        return { done: true }
      }
      forceNoMerge = true
    }

    // fast path: a subtree that needs no work is copied without frames, rule resolution or link checks; one
    // output instance per input instance
    if (!fresh && !rewalk && !forceNoMerge && !parent?.noMerge && engine.fastPath !== false) {
      if (!c.hasUnclean || !c.unclean.has(value)) {
        const height = subtreeHeight(value)
        if (height !== DIRTY && depth + height <= settings.maxDepth) {
          const copy = cleanCopy(c, value)
          if (copy) {
            safeSet(state.node, nodeKey, copy)
            return { done: true }
          }
        }
      }
    }

    const tooDeep = depth > settings.maxDepth
    if (tooDeep && !parent?.noMerge) {
      emitOnce(c, "maxDepth", "max-depth", ctx, { message: ErrorMessage.maxDepthExceeded(settings.maxDepth), values: [] })
    }
    const frame: Frame = { value, holder: state.node, key: nodeKey, depth, rewalk, noMerge: forceNoMerge || tooDeep || !!parent?.noMerge, at: ctx, rules, fresh }
    c.stack.push(frame)
    if (!rewalk && !fresh) { c.active.set(value, frame) }

    // a $ref of the output whose pointer runs through a rewritable node (also one copied without merging): checked
    // after the clone pass of a whole-document merge
    if (c.wholeDocument && !Array.isArray(value) && isRefNode(value) && ownersOf(c, value.$ref).length) { c.ownerRefs = true }

    if (frame.noMerge) { return }

    if (Array.isArray(value)) {
      // every branch made unsatisfiable by merging: the combinary itself is a contradiction worth reporting;
      // a combinary that was already unsatisfiable in the input is not
      if (value.length && isCombinaryKey(key) && rules && !value.every(isUnsatisfiable)) {
        return {
          exitHook: () => {
            const branches = state.node[key]
            if (Array.isArray(branches) && branches.length && branches.every(isUnsatisfiable)) {
              // the branches' frames are finished first: the issue belongs to the array's frame
              popFrames(c, branches)
              emit(c, "unsatisfiable-combinator", ctx, { message: ErrorMessage.mergeError(), values: value, keyword: String(key) })
            }
          }
        }
      }
      return
    }

    const node = value as Record<string, any>

    if (!isAllOfMergeRule(rules)) {
      if (isContainerKey(key) && rules) {
        const origin = containerOrigin.get(node)
        if (origin) {
          // a copy of a container whose original (or an earlier copy) is already cloned: the members are the same
          // instances, so their outputs are reused and the re-walk is skipped
          const cached = containerOutput.get(origin)
          // an output holding a cycle $ref into another document is not reused for this one
          const output = cached && cached.rules === rules && reusable(c, cached.output, cached.source) ? cached.output : undefined
          if (output && share(c, output, frame, ctx)) {
            replayOutput(c, output, ctx, node)
            safeSet(state.node, nodeKey, safeClone(output))
            return { done: true }
          }
          return { exitHook: () => { if (!output) { containerOutput.set(origin, { output: state.node[key] as object, source: c.index.source, rules }) } } }
        }
        // remember the finished output of an original container
        return { exitHook: () => { containerOutput.set(node, { output: state.node[key] as object, source: c.index.source, rules }) } }
      }
      return
    }

    let items: unknown[]
    let sibling: Record<string, any> | undefined
    let ownItem: unknown
    // keepSourceOrder: where the items and the sibling content are written in the node
    let order: ItemsOrder | undefined

    if (hasOwn(node, "allOf")) {
      // a $ref of the output points through this allOf, the node is kept unmerged (its members are merged)
      if (keepUnmerged?.has(node)) { return }
      if (!fresh) { c.rewritten.add(node) }
      const parts = fresh ? splitNode(node) : split(node)
      if (!parts.allOf) {
        // allOf of a wrong type is ignored and reported; the rest of the node is kept
        emit(c, "malformed-allof", ctx, { message: ErrorMessage.malformedValue("allOf"), values: [node.allOf], keyword: "allOf" })
        return { value: parts.sibling }
      }
      items = parts.allOf
      sibling = parts.hasSibling ? parts.sibling : undefined
      // a oneOf/anyOf product branch: every component is a branch whose $ref target keeps its annotations;
      // a branch distributed by mergeCombinarySibling: that branch
      ownItem = productBranches.has(node) || distributedBranch.get(node)
      if (keepSourceOrder) {
        const at = positionIn(node, "allOf")
        order = { placements: freshOrder.get(node) ?? items.map(() => at), sibling: node }
      }
    } else if (c.wholeDocument && isRefNode(node) && !(mergeRefSibling && refRest(node)) && ownersOf(c, node.$ref).length) {
      // a $ref whose pointer runs through a node the merge rewrites would dangle (through an allOf member,
      // into a member a contradiction drops) or silently mean the merged, stricter value (a sibling member of a merged
      // node). During the pass it is replaced by a copy of the ORIGINAL target, inlined like a one-item allOf and merged
      // in its own right (its own allOf merged, cycles follow the cycle rules, limits apply); after the pass (relink) the copy
      // becomes a link to the matching merged location again when the value there is equal. A broken or external ref
      // and a non-schema target are left as they are
      const owners = ownersOf(c, node.$ref)
      const resolved = resolveChain(c.index, node.$ref)
      if (!resolved.ok || !(isPlainObject(resolved.target) || typeof resolved.target === "boolean")) { return }
      // ... unless every rewritable node on the way is kept unmerged: then the pointer keeps its meaning
      if (keepUnmerged && owners.every((owner) => keepUnmerged!.has(owner))) { return }
      const rest = refRest(node)
      frame.site = { node, rest, rules, path: buildPointer(ctx.path), candidates: linkCandidates(c, node.$ref, resolved.target) }
      // the copy and everything around it is specific to this call's output (relink rewrites it in place)
      frame.tainted = true
      items = [{ $ref: node.$ref }]
      sibling = undefined
      // a reference resolution, not a merge: the target keeps its annotations (refAnnotations, #222)
      ownItem = true
      // the `{ $ref }` item is placed by the node's key order (its target where the node writes $ref)
      if (keepSourceOrder) { order = { placements: [node], sibling: node } }
      // the siblings apply next to the reference in every draft (author intent; draft-04/06/07 and OpenAPI 3.0
      // validators would ignore them): the copy is the conjunction of the target and the siblings
      if (rest) { sibling = rest }
      const target = resolved.target
      if (!sibling && isPlainObject(target) && hasUnevaluated(target)) {
        // a target with its own unevaluated* would stay a `{ $ref }` fragment as an allOf item: the copy is the target
        // itself, merged as the node (exact: nothing else is conjoined with it)
        const ref = node.$ref
        if ((c.inlined.get(target) ?? 0) + 1 > settings.maxRefExpansion) {
          emitOnce(c, target, "ref-expansion-limit", ctx, { message: ErrorMessage.refExpansionExceeded(ref, settings.maxRefExpansion), values: [ref], ref })
          return
        }
        if (c.expanded + weightOf(target) > settings.expansionBudget) {
          reportBudget(c, ctx, [ref], ref)
          return
        }
        commitTargets(c, frame, [{ target, ref }])
        items = []
        sibling = withoutIdentity(target)
        if (order) { order = { placements: [] } }
      }
    } else if (mergeRefSibling && isRefNode(node)) {
      const rest = refRest(node)
      if (!rest || keepUnmerged?.has(node)) { return }
      // a broken or external $ref with siblings is left as it is
      const resolved = resolveChain(c.index, node.$ref)
      if (!resolved.ok) {
        // an external $ref next to siblings was silent before: a new issue without the legacy callback
        const code = resolved.reason === "external" ? "external-ref" : resolved.reason === "cycle" ? "ref-cycle" : "broken-ref"
        emit(c, code, ctx, { message: code === "external-ref" ? undefined : ErrorMessage.refResolveError(), ref: node.$ref, keyword: "$ref", legacy: code !== "external-ref" })
        return
      }
      // $ref with sibling content: allOf of the reference and the siblings
      c.rewritten.add(node)
      items = [{ $ref: node.$ref }]
      sibling = rest
      // the `{ $ref }` item is placed by the node's key order (its target where the node writes $ref)
      if (keepSourceOrder) { order = { placements: [node], sibling: node } }
    } else if (mergeCombinary) {
      // a $ref of the output points through this node, its siblings are not distributed
      if (keepUnmerged?.has(node)) { return }
      if (isDistributable(node)) { c.rewritten.add(node) }
      const combinaryKey = isAnyOfNode(node) && rules["/anyOf"] ? "anyOf" : isOneOfNode(node) && rules["/oneOf"] ? "oneOf" : undefined
      if (!combinaryKey) { return pruneOnly(c, frame, node, state.node, nodeKey, rules) }
      const distributed = distribute(c, node, combinaryKey, rules[`/${combinaryKey}`] as MergeRule, ctx)
      if (distributed === node) { return pruneOnly(c, frame, node, state.node, nodeKey, rules) }
      return { value: distributed, exitHook: () => simplifyMerged(c, frame, state.node, nodeKey, rules) }
    } else {
      return pruneOnly(c, frame, node, state.node, nodeKey, rules)
    }

    const collected = collectItems(c, items, node, sibling, ownItem, order)

    if (collected.malformed.length) {
      emit(c, "malformed-allof-item", ctx, { message: ErrorMessage.malformedValue("allOf item"), values: collected.malformed, keyword: "allOf" })
    }

    // maxRefExpansion: a target inlined too often keeps its $ref items, the node is left as it is
    if (collected.limited) {
      c.rewritten.delete(node)
      const { target, ref, budget } = collected.limited
      if (budget) {
        reportBudget(c, ctx, [ref], ref)
      } else {
        emitOnce(c, target, "ref-expansion-limit", ctx, { message: ErrorMessage.refExpansionExceeded(ref, settings.maxRefExpansion), values: [ref], ref })
      }
      return
    }

    for (const { message, ref } of collected.unmergeable) {
      emit(c, "schema-format-kept", ctx, { message, values: [ref], ref })
    }
    if (collected.unevaluated.length) {
      emit(c, "unevaluated-kept", ctx, { values: collected.unevaluated, keyword: "allOf" })
    }

    if (collected.broken.length) {
      for (const { ref, code } of collected.broken) {
        // the legacy callback receives every unresolvable $ref of an allOf as before (also an external one)
        emit(c, code, ctx, { message: ErrorMessage.refResolveError(), ref, keyword: "allOf" })
      }
      commitTargets(c, frame, collected.targets)
      // the node keeps its structure: siblings stay in place, resolvable items are resolved, broken ones stay `$ref`
      const allOf = [...collected.items.slice(0, collected.withoutSibling), ...collected.fragments]
      const result: Record<string, any> = sibling ? safeClone(sibling) : {}
      safeSet(result, "allOf", allOf)
      return { value: result }
    }

    const schemas = collected.items
    const { fragments } = collected

    // contradictions inside a oneOf/anyOf branch are legitimate (the branch is just impossible): not reported
    const silent = typeof key === "number" && !!parent && isCombinaryKey(parent.key)
    const report = (values: any[], message?: string, hint?: IssueHint) => {
      const code = hint?.code ?? (message ? "merge-conflict" : "unsatisfiable")
      if (!message && silent && MERGE_ISSUES[code].category === "contradiction") { return }
      emit(c, code, ctx, { message: message ?? ErrorMessage.mergeError(), values, keyword: hint?.keyword, reason: hint?.reason })
    }

    if (schemas.includes(false)) {
      // a `false` item: reported once per node (it was silent before: no legacy callback)
      if (!silent) { emit(c, "unsatisfiable", ctx, { message: ErrorMessage.mergeError(), values: [false], keyword: "allOf", reason: "false-item", legacy: false }) }
      return { value: contradiction(sibling) }
    }
    if (!schemas.length && !fragments.length) { return { value: {} } }

    if (schemas.length === 1 && !fragments.length) {
      const single = schemas[0]
      const original = identityOrigin.get(single) ?? single
      // the conjunction is one node that is being cloned higher up the path: reference it
      if (c.active.has(original)) {
        frame.tainted = true
        safeSet(state.node, nodeKey, cycleRef(c, original, ctx))
        return { done: true }
      }
      if (doneGet(c.done, single, rules) !== NOT_DONE) {
        let output = doneGet(c.done, single, rules)
        if (!share(c, output, frame, ctx)) { return }
        replayOutput(c, output, ctx, node)
        commitTargets(c, frame, collected.targets)
        // a copy is its own instance (relink replaces it by identity, never the location it was shared from)
        if (frame.site && typeof output === "object" && output !== null) { output = safeClone(output) }
        safeSet(state.node, nodeKey, output)
        if (mapSources) { recordSources(output, collected, sourceCall(c, node, ctx)) }
        return { done: true }
      }
      commitTargets(c, frame, collected.targets)
      const singleCall = mapSources ? sourceCall(c, node, ctx) : undefined
      // the single item gets the simplifications of a merged node too (merge is idempotent)
      return {
        value: single,
        exitHook: () => {
          simplifyMerged(c, frame, state.node, nodeKey, rules, report)
          if (singleCall) { recordSources(state.node[nodeKey], collected, singleCall) }
        },
      }
    }

    let memoKey: object[] = fragments.length ? [...schemas, FRAGMENT_MARK, ...fragments] : schemas
    // keepSourceOrder: the same items written in another order give another output
    const reordered = collected.written && inWrittenOrder(schemas, collected.written)
    if (reordered) { memoKey = [...memoKey, ORDER_MARK, ...reordered] }
    let entry = c.memo.get(memoKey)
    // an output with a cycle $ref into another document is not reused for this one
    // an output with a cycle $ref into another document (or into another call's output) is not reused here
    if (entry?.done && !reusable(c, entry.node, entry.source)) { entry = undefined }
    if (entry) {
      if (entry.done) {
        if (!share(c, entry.node, frame, ctx)) { return }
        replay(c, entry.issues, ctx, node)
        const output = frame.site && typeof entry.node === "object" && entry.node !== null ? safeClone(entry.node) : entry.node
        safeSet(state.node, nodeKey, output)
        if (mapSources) { recordSources(output, collected, sourceCall(c, node, ctx)) }
        return { done: true }
      }
      // the same conjunction is being merged higher up the current path: reference the source location of the
      // node that started it (the unmerged original, semantically equal); when that pointer runs through a node the
      // merge rewrites, a whole-document merge references the output location of that node's frame;
      // outside source keep this node's allOf
      const pointer = c.index.pointerOf(entry.origin)
      if (pointer !== undefined && ownersOf(c, `#${pointer}`).length && c.wholeDocument && entry.frame) {
        frame.tainted = true
        safeSet(state.node, nodeKey, outputRef(entry.frame))
        return { done: true }
      }
      if (pointer === undefined) {
        c.rewritten.delete(node)
        return
      }
      frame.tainted = true
      if (ownersOf(c, `#${pointer}`).length) { c.ownerRefs = true }
      return { value: { $ref: `#${pointer}` } }
    }

    commitTargets(c, frame, collected.targets)

    let result: unknown
    if (!schemas.length) {
      const kept = settings.dedupeFragments ? dedupeValues(fragments) : fragments
      result = kept.length === 1 ? kept[0] : { allOf: [...kept] }
    } else {
      let merged = schemas.length === 1
        ? safeClone(schemas[0] as Record<string, any>)
        : intersectIn(c, schemas, {
            mergeRules: rules,
            // a path up to this depth is cheap to build and lets intersect use plain contexts; deeper ones stay lazy
            path: frame.depth <= EAGER_PATH_DEPTH ? ctx.path : undefined,
            at: frame.depth <= EAGER_PATH_DEPTH ? undefined : ctx,
            branchBudget: settings.branchBudget,
            budget: c.budget,
            settings,
            report,
            forward: (issue) => forwardIssue(c, ctx, issue, true),
            mergeNested: (values, nestedRules) => createMerger({ ...options, source: c.index.source, freezeOutput: false, sourceMap: false, onIssue: (issue) => forwardIssue(c, ctx, issue, false), issueLevel: "warning" }).merge({ allOf: values }, { rules: nestedRules }),
          })
      if (merged === UNCHANGED) {
        c.rewritten.delete(node)
        return
      }
      if (merged === false) { return { value: contradiction(sibling) } }
      if (collected.written) { merged = inSourceOrder(c, merged, schemas, collected.written, !reordered && !collected.interleaved) }
      if (fragments.length) {
        const allOf = Array.isArray(merged.allOf) ? [...merged.allOf, ...fragments] : [...fragments]
        safeSet(merged, "allOf", settings.dedupeFragments ? dedupeValues(allOf) : allOf)
      }
      result = merged
      if (mapSources && isPlainObject(merged)) { derivedFrom!.set(merged, schemas) }
    }
    // (kept fragments alone are found below the node's own sources)
    const mergedCall = mapSources && schemas.length ? sourceCall(c, node, ctx) : undefined

    if (mergeCombinary && isPlainObject(result)) {
      if (isAnyOfNode(result) && rules["/anyOf"]) {
        result = distribute(c, result, "anyOf", rules["/anyOf"] as MergeRule, ctx)
      } else if (isOneOfNode(result) && rules["/oneOf"]) {
        result = distribute(c, result, "oneOf", rules["/oneOf"] as MergeRule, ctx)
      }
    }

    const created: MemoEntry = { origin: node, source: c.index.source, done: false, frame }
    c.memo.set(memoKey, created)
    inProgress.add(created)

    return {
      value: result,
      exitHook: () => {
        simplifyMerged(c, frame, state.node, nodeKey, rules, report)
        // the subtree's frames are finished: the entry keeps the issues of its merge for replay
        popFrames(c, state.node[nodeKey])
        created.issues = { source: c.index.source, depth: frame.depth, issues: frame.issues ? [...frame.issues] : [] }
        created.node = state.node[nodeKey]
        created.done = true
        created.frame = undefined
        inProgress.delete(created)
        if (mergedCall) { recordSources(state.node[nodeKey], collected, mergedCall) }
      }
    }
  }

  // values that are not part of the clone pass (the siblings of a link, a target compared on its own) are merged in
  // fragment mode against the call's source, without reporting (the pass reported them already or they are discarded)
  const fragmentMerge = (c: CallState, value: unknown, rules: MergeRules): unknown => {
    return createMerger({ ...options, source: c.index.source, freezeOutput: false, sourceMap: false, onMergeError: undefined, onRefResolveError: undefined }).merge(value, { rules })
  }

  // replaces every occurrence of a key of `map` in the output below `holder` (by identity; frozen subtrees are outputs
  // of earlier calls and hold no copy of this call)
  const replaceAll = (holder: Record<string | number, unknown>, map: Map<unknown, unknown>) => {
    const root = holder[JSON_ROOT_KEY]
    if (map.has(root)) {
      safeSet(holder, JSON_ROOT_KEY, map.get(root))
      return
    }
    if (typeof root !== "object" || root === null) { return }
    const seen = new Set<object>()
    const stack: object[] = [root]
    while (stack.length) {
      const node = stack.pop() as Record<string, unknown>
      if (seen.has(node) || Object.isFrozen(node)) { continue }
      seen.add(node)
      for (const key of Object.keys(node)) {
        const child = node[key]
        if (typeof child !== "object" || child === null) { continue }
        if (map.has(child)) {
          safeSet(node, key, map.get(child))
        } else if (!seen.has(child)) {
          stack.push(child)
        }
      }
    }
  }

  /**
   * after the clone pass of a whole-document merge: every copy that replaced a `$ref` (a site) becomes a
   * link again when the merged output holds the same value at the pointer itself or at its matching location (allOf
   * member segments removed). "Same" is structural deep equality (key order ignored, `$ref` strings compared literally)
   * between the output value at that location and the original target merged on its own in this call (the copy; for a
   * `$ref` with siblings, the target merged without them). All decisions are taken on the output as the pass left it;
   * a pointer into a copy that became a link is then rewritten to the same place below the link's target, and a link
   * that does not resolve in the final output is turned back into its copy.
   */
  const relink = (c: CallState, holder: Record<string | number, unknown>) => {
    popFrames(c, FLUSH)
    if (!c.sites.size && !c.sitePositions.length) { return }
    const index = createResolutionIndex(holder[JSON_ROOT_KEY])

    // a candidate whose path runs through oneOf / anyOf branches that dropFalseBranches / dedupeAnyOf moved, with
    // the new indexes (undefined when nothing moved, or the branch was removed); walked in the output
    const shifted = (candidate: string): string | undefined => {
      const segments = segmentsOf(candidate)
      const out: string[] = []
      let value: unknown = holder[JSON_ROOT_KEY]
      let changed = false
      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i]
        if (typeof value !== "object" || value === null) { return undefined }
        const moved = isCombinaryKey(segment) && !Array.isArray(value) && i + 1 < segments.length ? c.shifts.get(value)?.[segment] : undefined
        if (moved) {
          const at = Number(segments[i + 1])
          const to = Number.isInteger(at) && at >= 0 ? moved[at] : undefined
          if (to === undefined) { return undefined }
          if (to !== at) { changed = true }
          out.push(segment, String(to))
          value = (value as Record<string, unknown[]>)[segment][to]
          i++
          continue
        }
        if (!hasOwn(value, segment)) { return undefined }
        out.push(segment)
        value = (value as Record<string, unknown>)[segment]
      }
      return changed ? `#${buildPointer(out)}` : undefined
    }

    const decide = (copy: unknown, site: Site): string | undefined => {
      const own = segmentsOf(`#${site.path}`)
      let reference: unknown = copy
      const candidates: string[] = []
      for (const candidate of site.candidates) {
        // the branch the pointer meant, at its new index, before whatever the old index holds now
        const moved = shifted(candidate)
        if (moved && !candidates.includes(moved)) { candidates.push(moved) }
        if (!candidates.includes(candidate)) { candidates.push(candidate) }
      }
      for (const candidate of candidates) {
        const segments = segmentsOf(candidate)
        // never a link to the copy itself or into it
        if ((segments.length === own.length && segments.every((segment, i) => segment === own[i])) || isPrefix(own, segments)) { continue }
        const resolved = index.resolve(candidate)
        if (!resolved.ok || (typeof copy === "object" && resolved.target === copy)) { continue }
        if (site.rest && reference === copy) { reference = fragmentMerge(c, { allOf: [{ $ref: site.node.$ref }] }, site.rules) }
        // `true` merges to `{}` (the same schema)
        if (deepEqual(resolved.target, reference) || (resolved.target === true && isEmptyObject(reference))) { return candidate }
      }
      return undefined
    }

    const linkOf = (site: Site, target: string): Record<string, unknown> => {
      const link: Record<string, unknown> = {}
      if (site.rest) {
        // the siblings as they are (merged in their own right): the same reading as the input $ref
        const rest = fragmentMerge(c, site.rest, site.rules)
        const siblings: Record<string, any> = isPlainObject(rest) ? rest : site.rest
        for (const key of Object.keys(site.node)) {
          if (key === "$ref") {
            safeSet(link, "$ref", target)
          } else if (hasOwn(siblings, key)) {
            safeSet(link, key, siblings[key])
          }
        }
        for (const key of Object.keys(siblings)) {
          if (!hasOwn(link, key)) { safeSet(link, key, siblings[key]) }
        }
      } else {
        safeSet(link, "$ref", target)
      }
      ownRefs.add(link)
      return link
    }

    const links = new Map<unknown, unknown>()     // copy -> link
    const copies = new Map<object, unknown>()     // link -> copy (to turn a link back)
    // every site whose copy stays in the output is reported (a copy instead of a link)
    const copied = new Set<Site>()
    const reportCopies = () => {
      for (const site of copied) {
        emit(c, "link-copied", undefined, { path: parsePointer(site.path), ref: site.node.$ref, keyword: "$ref", node: site.node })
      }
    }
    // pointers below a copy that became a link move below the link's target, except into the link's own siblings
    const converted: { from: string[], to: string[], siblings: Record<string, unknown> }[] = []
    for (const [copy, site] of c.sites) {
      const target = decide(copy, site)
      if (target === undefined) {
        copied.add(site)
        continue
      }
      const link = linkOf(site, target)
      links.set(copy, link)
      copies.set(link, copy)
      converted.push({ from: segmentsOf(`#${site.path}`), to: segmentsOf(target), siblings: link })
    }
    for (const { holder: at, key, site } of c.sitePositions) {
      const copy = at[key]
      if (typeof copy === "object" && copy !== null) { continue }
      const target = decide(copy, site)
      if (target === undefined) {
        copied.add(site)
        continue
      }
      const link = linkOf(site, target)
      safeSet(at, key, link)
      copies.set(link, copy)
      converted.push({ from: segmentsOf(`#${site.path}`), to: segmentsOf(target), siblings: link })
    }
    if (!copies.size) {
      reportCopies()
      return
    }
    if (links.size) { replaceAll(holder, links) }

    // pointers into a copy that became a link: the same place below the link's target (equal value)
    const root = holder[JSON_ROOT_KEY]
    if (typeof root === "object" && root !== null) {
      const seen = new Set<object>()
      const stack: object[] = [root]
      while (stack.length) {
        const node = stack.pop() as Record<string, unknown>
        if (seen.has(node) || Object.isFrozen(node)) { continue }
        seen.add(node)
        if (!Array.isArray(node) && typeof node.$ref === "string" && node.$ref.startsWith("#/")) {
          let segments = segmentsOf(node.$ref)
          let changed = false
          for (let round = 0; round <= converted.length; round++) {
            const move = converted.find(({ from, siblings }) => isPrefix(from, segments) && !hasOwn(siblings, segments[from.length]))
            if (!move) { break }
            segments = [...move.to, ...segments.slice(move.from.length)]
            changed = true
          }
          if (changed) {
            node.$ref = `#${buildPointer(segments)}`
            ownRefs.add(node)
          }
        }
        for (const key of Object.keys(node)) {
          const child = node[key]
          if (typeof child === "object" && child !== null && !seen.has(child)) { stack.push(child) }
        }
      }
    }

    // a link that does not resolve in the final output (a pathological chain of links) is turned back into its copy
    for (let round = 0; round <= copies.size; round++) {
      const finalIndex = createResolutionIndex(holder[JSON_ROOT_KEY])
      const failed = new Map<unknown, unknown>()
      for (const [link, copy] of copies) {
        if (!finalIndex.resolve((link as Record<string, string>).$ref).ok) { failed.set(link, copy) }
      }
      if (!failed.size) { break }
      for (const link of failed.keys()) {
        const site = c.sites.get(failed.get(link) as object)
        if (site) { copied.add(site) }
        copies.delete(link as object)
      }
      replaceAll(holder, failed)
    }
    reportCopies()
  }

  // the call that merges a node, for its record
  const sourceCall = (c: CallState, node: unknown, ctx: { path: JsonPath }): SourceCall => ({ value: callValue, index: c.index, node, at: ctx.path })

  // records the output of a merged node with the items it is merged from (when it is written: at once for a shared
  // output, after the subtree, and its simplifications, for a new one); a shared output keeps its first record
  const recordSources = (output: unknown, record: SourceRecord, source: SourceCall) => {
    if (!record.items.length || typeof output !== "object" || output === null || sourceRecords!.has(output)) { return }
    record.source = source
    sourceRecords!.set(output, record)
  }

  // the raw hook: a whole-document clone relinks its link copies when the root is finished
  const hook: SyncCloneHook<{}> = (ctx) => {
    const response = visit(ctx)
    if (ctx.key !== undefined || !call.wholeDocument) { return response }
    const c = call
    const holder = ctx.state.node as Record<string | number, unknown>
    const finish = () => relink(c, holder)
    if (!response) { return { exitHook: finish } }
    const previous = response.exitHook
    return { ...response, exitHook: previous ? () => { previous(); finish() } : finish }
  }

  // fragment mode: (source, value, rules) -> finished output and its issues. A merger's options are fixed and inputs
  // must not change while it is in use, so a repeated call returns the same output and replays the issues
  const results = new LazyWeakMap<object, WeakMap<object, Map<unknown, { output: unknown, issues: MergeIssue[] }>>>()

  const cachedResult = (source: unknown, value: unknown, rules: unknown) => {
    if (typeof source !== "object" || source === null || typeof value !== "object" || value === null) { return undefined }
    return results.get(source)?.get(value)?.get(rules)
  }

  const cacheResult = (source: unknown, value: unknown, rules: unknown, output: unknown, issues: MergeIssue[]) => {
    if (typeof source !== "object" || source === null || typeof value !== "object" || value === null) { return }
    let byValue = results.get(source)
    if (!byValue) {
      byValue = new WeakMap()
      results.set(source, byValue)
    }
    let byRules = byValue.get(value)
    if (!byRules) {
      byRules = new Map()
      byValue.set(value, byRules)
    }
    byRules.set(rules, { output, issues })
  }

  const mergeWith = (value: unknown, callOptions?: Pick<MergeOptions, "rules" | "source" | "onIssue">): unknown => {
    const rules: MergeRules = callOptions?.rules ?? options.rules ?? selectMergeRules(value)
    const previousSource = configuredSource
    const previousHasSource = hasConfiguredSource
    const previousSink = callSink
    const previousHasSink = hasCallSink
    if (callOptions && "source" in callOptions) {
      configuredSource = callOptions.source
      hasConfiguredSource = callOptions.source !== undefined
    }
    if (callOptions && "onIssue" in callOptions) {
      callSink = callOptions.onIssue
      hasCallSink = true
    }
    let completed = false
    const previousValue = callValue
    callValue = value
    // whole-document mode: refs are resolved against the merged value itself, so the output must resolve them
    const wholeDocument = !hasConfiguredSource || configuredSource === value
    try {
      if (!wholeDocument) {
        const hit = cachedResult(configuredSource, value, rules)
        if (hit) {
          const keys = new Set<string>()
          for (const issue of hit.issues) {
            const pointer = issue.sourcePointer === undefined && activeSink() ? pointerOfIssue(issue) : undefined
            offer(keys, pointer === undefined ? issue : freezeIssue({ ...issue, path: [...issue.path], sourcePointer: pointer }))
          }
          completed = true
          return hit.output
        }
      }
      let result: unknown
      for (;;) {
        // circular: false: the hook keeps its own identity memo (shared outputs) and cycle detection; lazyPath: a
        // node's path is built only when it is read (an issue, a $ref site, a merged allOf), most nodes never read it
        result = syncClone(value, hook, { rules, circular: false, lazyPath: true })
        // finish the frames of the last path (done memo, inlining counts, cycle-$ref taint)
        popFrames(call, FLUSH)
        if (!wholeDocument || !call.ownerRefs || !call.hasRewritten) { break }
        // keep-unmerged fallback: a $ref left in the output that the link rules could neither link nor copy (kept by maxRefExpansion /
        // expansionBudget / maxDepth, outside a schema location, inside the siblings of a link) whose pointer runs
        // through a node the merge rewrote would dangle or resolve to the merged value: keep those nodes unmerged and
        // merge again (each round keeps at least one more node, so this terminates)
        const keep = new Set(keepUnmerged ?? [])
        for (const ref of collectLocalRefs(result, ownRefs)) {
          for (const owner of ownersOf(call, ref)) {
            if (call.rewritten.has(owner)) { keep.add(owner) }
          }
        }
        if (keep.size === (keepUnmerged?.size ?? 0)) { break }
        keepUnmerged = keep
        // the next round delivers only what this one has not
        carry = { seen: call.seen, reported: call.reported }
        // the memo and the container cache hold outputs merged without the kept nodes
        memos = new WeakMap()
        containerOutput = new LazyWeakMap()
      }
      // the nodes the keep-unmerged fallback kept unmerged (their members are merged)
      for (const node of keepUnmerged ?? []) {
        const pointer = call.index.pointerOf(node)
        emit(call, "kept-for-link", undefined, { path: pointer === undefined ? [] : parsePointer(pointer), keyword: "allOf", node })
      }
      completed = true
      if (options.freezeOutput) { result = deepFreeze(result) }
      // the output of the call is merged from the value (unless it is the output of a merged node)
      if (mapSources) { recordSources(result, { items: [value] }, { value, index: call.index, node: value, at: [] }) }
      if (!wholeDocument) { cacheResult(configuredSource, value, rules, result, call.issues) }
      return result
    } finally {
      if (keepUnmerged) {
        // outputs merged with kept nodes are not shared with later calls
        keepUnmerged = undefined
        memos = new WeakMap()
        containerOutput = new LazyWeakMap()
      }
      configuredSource = previousSource
      hasConfiguredSource = previousHasSource
      callSink = previousSink
      hasCallSink = previousHasSink
      carry = undefined
      callValue = previousValue
      // an interrupted run (a hook threw) leaves entries without a result: forget them
      if (!completed) { abortInProgress() }
      call.stack.length = 0
      call.active.clear()
    }
  }

  // ---- source map lookup (built only with the option) ----
  const createSourcesOf = (records: LazyWeakMap<object, SourceRecord>, derived: LazyWeakMap<object, unknown>, refs: LazyWeakMap<object, string>, links: LazyWeakMap<object, MemberLink>): Merger["sourcesOf"] => {

    // the value at `path` of `document` (own members only), or undefined
    const valueAt = (document: unknown, path: readonly (string | number)[]): unknown => {
      let value = document
      for (let i = 0; i < path.length; i++) {
        if (typeof value !== "object" || value === null) { return undefined }
        const key = Array.isArray(value) ? Number(path[i]) : path[i]
        if (!hasOwn(value, String(key))) { return undefined }
        value = (value as Record<string | number, unknown>)[key]
      }
      return value
    }

    // the location of the target of a $ref in the call's source, from its pointer (undefined for an anchor, an external
    // ref or a pointer that runs through another $ref)
    // the segments of a local JSON pointer $ref (null for an external or anchor ref), parsed once per ref
    const refSegments = new Map<string, string[] | null>()
    const refPlace = (target: object, ref: string, source: SourceCall): Place | undefined => {
      let segments = refSegments.get(ref)
      if (segments === undefined) {
        const { filePath, pointer } = parseRef(ref)
        segments = filePath || isAnchorPointer(pointer) ? null : parsePointer(pointer)
        refSegments.set(ref, segments)
      }
      if (!segments) { return undefined }
      const document = source.index.source
      const path: JsonPath = []
      let value = document
      for (let i = 0; i < segments.length; i++) {
        if (typeof value !== "object" || value === null) { return undefined }
        const key = Array.isArray(value) ? Number(segments[i]) : segments[i]
        if (!hasOwn(value, String(key))) { return undefined }
        value = (value as Record<string | number, unknown>)[key]
        path.push(key)
      }
      return value === target ? { document, path } : undefined
    }

    // the location of an input value: below the value it is linked from (an allOf member, a $ref target), the merged node
    // at its path in the call's value, or found in the call's value or source by an index (the last resort: it indexes
    // the whole document once). Memoized per call value
    let places: WeakMap<object, WeakMap<object, Place | null>> | undefined
    const placeOf = (item: object, source: SourceCall, depth = 0): Place | undefined => {
      const memoKey = typeof source.value === "object" && source.value !== null ? source.value : source.index
      places ??= new WeakMap()
      let known = places.get(memoKey)
      if (!known) { places.set(memoKey, known = new WeakMap()) }
      const cached = known.get(item)
      if (cached !== undefined) { return cached ?? undefined }
      let place: Place | undefined
      if (item === source.value) {
        place = { document: source.value, path: [] }
      } else if (item === source.node && valueAt(source.value, source.at) === item) {
        place = { document: source.value, path: [...source.at] }
      }
      const link = place || depth > MAX_LINK_DEPTH ? undefined : links.get(item)
      if (link) {
        const parent = placeOf(link.parent, source, depth + 1)
        if (parent) { place = { document: parent.document, path: [...parent.path, link.key, link.index] } }
      }
      const ref = place ? undefined : refs.get(item)
      if (ref !== undefined) { place = refPlace(item, ref, source) }
      if (!place && typeof source.value === "object" && source.value !== null) {
        const inValue = indexFor(source.value).pathOf(item)
        if (inValue !== undefined) { place = { document: source.value, path: inValue } }
      }
      if (!place && source.index.source !== source.value) {
        const inSource = source.index.pathOf(item)
        if (inSource !== undefined) { place = { document: source.index.source, path: inSource } }
      }
      known.set(item, place ?? null)
      return place
    }

    // the input values the items of a record stand for (copies the merge made mapped back), built once per record
    let locatedCache: WeakMap<SourceRecord, Location[]> | undefined
    const located = (record: SourceRecord): Location[] => {
      locatedCache ??= new WeakMap()
      const cached = locatedCache.get(record)
      if (cached) { return cached }
      const out: Location[] = []
      // one item that is itself an input value (the common case): no walk
      if (record.items.length === 1) {
        const item = record.items[0]
        if (typeof item === "object" && item !== null && !identityOrigin.has(item) && derived.get(item) === undefined) {
          out.push({ node: item, anchor: item, record, steps: undefined })
          locatedCache.set(record, out)
          return out
        }
      }
      const seen = new Set<object>()
      const stack: unknown[] = []
      for (let i = record.items.length - 1; i >= 0; i--) { stack.push(record.items[i]) }
      while (stack.length) {
        const item = stack.pop()
        if (typeof item !== "object" || item === null || seen.has(item)) { continue }
        seen.add(item)
        const original = identityOrigin.get(item)
        if (original) {
          stack.push(original)
          continue
        }
        const parts = derived.get(item)
        if (Array.isArray(parts)) {
          for (let j = parts.length - 1; j >= 0; j--) { stack.push(parts[j]) }
          continue
        }
        if (parts !== undefined) {
          stack.push(parts)
          continue
        }
        out.push({ node: item, anchor: item, record, steps: undefined })
      }
      locatedCache.set(record, out)
      return out
    }

    // the index of the member of a source list that holds `value` (the member at `key` when it is equal, else the first
    // equal one; a list read alone keeps the position)
    const memberIndex = (list: unknown[], key: string | number, value: unknown, alone: boolean): number => {
      const at = typeof key === "number" ? key : Number(key)
      const inRange = Number.isInteger(at) && at >= 0 && at < list.length
      if (inRange && deepEqual(list[at], value)) { return at }
      for (let i = 0; i < list.length; i++) {
        if (deepEqual(list[i], value)) { return i }
      }
      return alone && inRange ? at : -1
    }

    // the locations of the value `child` at `key` below `from` (the locations of its parent)
    // (`next`: the key read below `child` next; an object location without it is dropped here, not after the next step)
    const below = (from: Location[], key: string | number, child: unknown, next?: string | number): Location[] => {
      const out: Location[] = []
      for (const location of from) {
        const { node } = location
        let step: string | number
        if (Array.isArray(node)) {
          step = memberIndex(node, key, child, from.length === 1)
          if (step < 0) { continue }
        } else if (isPlainObject(node) && hasOwn(node, String(key))) {
          step = key
        } else {
          continue
        }
        const value = (node as Record<string | number, unknown>)[step]
        if (next !== undefined && isPlainObject(value) && !hasOwn(value, String(next))) { continue }
        out.push({ node: value, anchor: location.anchor, record: location.record, steps: { up: location.steps, key: step } })
      }
      // a value one of several sources writes as it is (the last title, the tightest bound) comes from those sources
      if (out.length > 1 && (typeof child !== "object" || child === null)) {
        const equal = out.filter((location) => location.node === child)
        if (equal.length) { return equal }
      }
      return out
    }

    // the locations of a record's items, each taken from the way to the record when an item is the value found there (no
    // own placement needed: the items of a node the merge made from the values at one key, a shared output)
    const reached = (items: Location[], found: Location[]): Location[] => {
      if (!found.length) { return items }
      let out: Location[] | undefined
      for (let i = 0; i < items.length; i++) {
        const match = found.find((location) => location.node === items[i].node)
        if (match) {
          out ??= items.slice()
          out[i] = match
        }
      }
      return out ?? items
    }

    const sourcesOf = (output: unknown, path: JsonPath = []): SourceLocation[] => {
      if (typeof output !== "object" || output === null) { return [] }
      const record = records.get(output)
      if (!record) { return [] }
      let locations = located(record)
      let value: unknown = output
      for (let k = 0; k < path.length; k++) {
        const key = path[k]
        if (!locations.length) { return [] }
        const child = typeof value === "object" && value !== null && hasOwn(value, String(key)) ? (value as Record<string | number, unknown>)[key] : undefined
        const own = typeof child === "object" && child !== null ? records.get(child) : undefined
        const found = below(locations, key, child, isPlainObject(child) ? path[k + 1] : undefined)
        locations = own ? reached(located(own), found) : found
        value = child
      }
      const out: SourceLocation[] = []
      for (const { anchor, record: owner, steps } of locations) {
        const place = owner.source ? placeOf(anchor, owner.source) : undefined
        if (!place) { continue }
        let length = 0
        for (let step = steps; step; step = step.up) { length++ }
        const full = new Array<string | number>(place.path.length + length)
        for (let i = 0; i < place.path.length; i++) { full[i] = place.path[i] }
        let i = full.length
        for (let step = steps; step; step = step.up) { full[--i] = step.key }
        out.push({ document: place.document, path: full })
      }
      return out
    }

    return sourcesOf
  }

  const sourcesOf = mapSources ? createSourcesOf(sourceRecords!, derivedFrom!, refLinks!, memberLinks!) : NO_SOURCES

  return { merge: mergeWith, hook, needsMerge: (value) => needsMerge(value), sourcesOf }
}

// the merger of the exported jsonSchemaMergeResolver (late-bound, see engine.ts)
engine.createMerger = createMerger
