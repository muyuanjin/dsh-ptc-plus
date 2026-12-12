import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { parse } from '@babel/parser'
import ts from 'typescript'
import { LEGACY_USER_BINDING_TRANSFORM, PREVIOUS_USER_BINDING_TRANSFORM,
  USER_BINDING_TRANSFORM } from '../internal/typescript-transform.js'
import {
  USER_BINDINGS_META_KEY,
  createUserBindingsSnapshot,
  normalizeUserBindingEntry,
  normalizeUserBindingsDocument,
  normalizeUserBindingsSnapshot,
  selectUserBindingsSnapshot,
  storedUserBindingsDocument,
  userBindingCatalogEntries,
  userBindingsDeclaration,
  userBindingsConfiguredContext,
  userBindingsSnapshotFromMeta,
  userBindingsSnapshotsEqual,
  withUserBindingsSnapshot,
} from '../internal/user-bindings.js'

function entry(overrides = {}) {
  return {
    id: 'helpers',
    name: 'helpers',
    scope: 'namespace',
    purpose: 'Reusable typed helpers.',
    enabled: true,
    source: `
/** Add two values. */
export function add(left: number, right: number): number { return left + right }
export async function later(value = 1) { return value }
export class Counter {
  constructor(public value: number) {}
  increment(by: number): number { return this.value += by }
  private hidden() {}
}
export const truth = true
`,
    ...overrides,
  }
}

function snapshotWire(entries, revision = 1, legacy = false) {
  return {
    version: legacy ? 1 : 2,
    ...(legacy ? {} : { transform: USER_BINDING_TRANSFORM }),
    revision,
    fingerprint: createHash('sha256')
      .update(JSON.stringify({ revision, entries: entries.map(item => item.fingerprint),
        ...(legacy ? {} : { transform: USER_BINDING_TRANSFORM }) }))
      .digest('hex'),
    entries,
  }
}

test('binding names are exact identifiers across entries, exports and snapshots', () => {
  const source = 'export const answer = 42'
  for (const name of ['helpers ', ' helpers', 'helpers/**/', 'helpers\n', '{ helpers }',
    '[helpers]', 'helpers = 1, extra', 'helpers = 1; const extra', String.raw`h\u0065lpers`,
    String.raw`\u0074ools`, 'tools/**/', 'await']) {
    assert.throws(() => normalizeUserBindingEntry(entry({ name, source })), /identifier/, name)
    assert.throws(() => normalizeUserBindingEntry(entry({ symbols: [name], source })), /identifier/, name)
  }
  assert.throws(() => normalizeUserBindingEntry(entry({
    source: 'const answer = 42; export { answer as "helpers " }',
  })), /identifier/)
  assert.throws(() => normalizeUserBindingEntry(entry({ name: 'tools', source })), /reserved/)
  for (const name of ['$', '_helpers', 'helpers2', '\u540d\u79f0', 'a\u200cb']) {
    const normalized = normalizeUserBindingEntry(entry({ name, source }))
    assert.equal(normalized.name, name)
    assert.equal(normalized.bindings[0].name, name)
    const ast = parse(normalized.declaration, { plugins: ['typescript'] })
    assert.equal(ast.program.body[0].declarations[0].id.name, name)
    assert.equal(normalizeUserBindingsSnapshot(snapshotWire([normalized])).entries[0].name, name)
  }
})

test('strict assertions and literal defaults use the recorded binding analysis', () => {
  const input = entry({ source: "import assert from 'node:assert/strict'; export function ok(x: unknown, label = 'value') { assert.ok(x, label) }" })
  const current = normalizeUserBindingEntry(input)
  assert.equal(current.durability, 'durable')
  assert.match(current.declaration, /label\?: string/)
  for (const transform of ['stateful-module-v2+amaro@1.1.11', PREVIOUS_USER_BINDING_TRANSFORM, LEGACY_USER_BINDING_TRANSFORM]) {
    const old = normalizeUserBindingEntry(input, { transform })
    assert.equal(old.durability, 'volatile')
    assert.match(old.declaration, /label\?: unknown/)
  }
})

test('long binding sources round-trip independently and reject trailing bytes', () => {
  const source = 'export const answer = 42' + ' '.repeat(6000)
  const snapshot = createUserBindingsSnapshot({ entries: [entry({ source })] })
  const meta = withUserBindingsSnapshot({}, snapshot)
  const stored = meta[USER_BINDINGS_META_KEY]
  assert.equal(stored.version, 4)
  assert.deepEqual(userBindingsSnapshotFromMeta(meta), snapshot)
  stored.payload = Buffer.concat([Buffer.from(stored.payload, 'base64'), Buffer.of(0)]).toString('base64')
  assert.throws(() => userBindingsSnapshotFromMeta(meta))
})

test('configured volatile bindings warn before activation and honor hidden presentation', () => {
  const source = "import fs from 'node:fs'; export function read() { return fs.existsSync('.') }"
  const item = entry({ source, symbols: ['read'] })
  const context = modelContext => userBindingsConfiguredContext(createUserBindingsSnapshot({
    entries: [{ ...item, modelContext }],
  }))
  assert.match(context(undefined).text, /volatile even before first use/)
  assert.equal(context({ enabled: false }), undefined)
})

test('large binding declarations are reconstructed and verified from compact result metadata', () => {
  const source = Array.from({ length: 32 }, (_, i) => `export function helper${i}(): number { return ${i} }`).join('\n')
  const snapshot = createUserBindingsSnapshot({ entries: [entry({ source, symbols: undefined })] })
  const metadata = withUserBindingsSnapshot({}, snapshot)
  const stored = metadata[USER_BINDINGS_META_KEY]
  assert.equal(stored.version, 3)
  assert.ok(JSON.stringify(stored).length < JSON.stringify(snapshot).length)
  assert.deepEqual(userBindingsSnapshotFromMeta(JSON.parse(JSON.stringify(metadata))), snapshot)
  for (const change of [{ source: source + ' ' }, { proof: '' }, { declaration: 'fake' }]) {
    const bad = structuredClone(metadata)
    Object.assign(bad[USER_BINDINGS_META_KEY].entries[0], change)
    assert.throws(() => userBindingsSnapshotFromMeta(bad))
  }
})

test('source-derived binding metadata accepts updates without publishing compiler names', () => {
  const source = `export const value: number = 1; export const value: number = 2;
    export function read(input: number) { const input = input + 1; const local = 1; const local = 2; return input + local }`
  const selected = normalizeUserBindingEntry(entry({ source }))
  assert.deepEqual(selected.symbols, ['value', 'read'])
  assert.match(selected.declaration, /value: number/)
  assert.match(selected.declaration, /read\(input: number\)/)
  assert.equal(selected.source, source)
  assert.doesNotMatch(selected.declaration, /__ptc|module_export/)
  const snapshot = createUserBindingsSnapshot({ entries: [entry({ source })] })
  assert.deepEqual(normalizeUserBindingsSnapshot(snapshot), snapshot)
})

test('known historical binding transforms validate with their original generation', () => {
  const original = normalizeUserBindingEntry(entry({
    source: 'export const value = 1; export class Box { constructor(public value:number){} }',
  }), { transform: LEGACY_USER_BINDING_TRANSFORM })
  assert.match(original.declaration, /new\(value: number\)/)
  const revision = 7
  const transform = LEGACY_USER_BINDING_TRANSFORM
  const snapshot = { version: 2, transform, revision, entries: [original], fingerprint: createHash('sha256')
    .update(JSON.stringify({ revision, entries: [original.fingerprint], transform })).digest('hex') }
  assert.deepEqual(normalizeUserBindingsSnapshot(snapshot), snapshot)
  assert.equal(selectUserBindingsSnapshot(snapshot, ['helpers']).transform, transform)
  assert.throws(() => normalizeUserBindingEntry(entry({ source: 'export const value = 1; export const value = 2' }), { transform }), /parsed/)

  const previous = normalizeUserBindingEntry(entry({
    source: 'interface Options { value: string } export class Box { constructor(public value: Options) {} }',
  }), { transform: PREVIOUS_USER_BINDING_TRANSFORM })
  assert.match(previous.declaration, /new\(value: unknown\): \{  \}/)
  assert.doesNotMatch(previous.declaration, /interface Options|value: Options/)
  const previousRevision = 8
  const previousSnapshot = {
    version: 2,
    transform: PREVIOUS_USER_BINDING_TRANSFORM,
    revision: previousRevision,
    entries: [previous],
    fingerprint: createHash('sha256').update(JSON.stringify({
      revision: previousRevision,
      entries: [previous.fingerprint],
      transform: PREVIOUS_USER_BINDING_TRANSFORM,
    })).digest('hex'),
  }
  assert.deepEqual(normalizeUserBindingsSnapshot(previousSnapshot), previousSnapshot)

  for (const historicalTransform of [LEGACY_USER_BINDING_TRANSFORM, PREVIOUS_USER_BINDING_TRANSFORM]) {
    const numeric = normalizeUserBindingEntry(entry({
      source: 'export class Numeric { 1(): string { return "one" } }',
    }), { transform: historicalTransform })
    assert.doesNotMatch(numeric.declaration, /"1"|one/)
    const computed = normalizeUserBindingEntry(entry({
      source: 'export class Computed { ["value"](): number { return 1 } }',
    }), { transform: historicalTransform })
    assert.doesNotMatch(computed.declaration, /value\(/)
  }
})

test('binding durability reflects source effects across both module transforms', () => {
  for (const transform of [LEGACY_USER_BINDING_TRANSFORM, USER_BINDING_TRANSFORM]) {
    for (const source of ['export const value: number = 42',
      'await tools.observe({ value: 1 }); export const value: number = 1',
      'import { Buffer } from "node:buffer"; export const value = Buffer']) {
      const normalized = normalizeUserBindingEntry(entry({ source }), { transform })
      assert.equal(normalized.durability, 'durable', `${transform}: ${source}`)
      assert.equal(normalized.volatileReason, undefined)
    }
    const external = normalizeUserBindingEntry(entry({
      source: 'import { value as external } from "./dependency.mjs"; export const value = external',
    }), { transform })
    assert.equal(external.durability, 'volatile')
    assert.match(external.volatileReason, /dependency\.mjs/)
  }
})

test('binding descriptors share runtime TypeScript normalization with module compilation', () => {
  const cases = [
    ['export enum Kind { A=1 }', ['Kind']],
    ['export const enum Kind { A=1 }', ['Kind']],
    ['export namespace Helpers { export const value=1 }', ['Helpers']],
    ['enum Kind { A=1 }; namespace Helpers { export const value=1 }; export {Kind as Choice,Helpers as API}', ['Choice','API']],
    ['export enum Kind { A=1 }; export enum Kind { B=2 }; export namespace Kind { export const count=2 }', ['Kind']],
    ['export namespace Helpers { export const a=1 }; export namespace Helpers { export const b=2 }', ['Helpers']],
  ]
  for (const [source, symbols] of cases) {
    for (const scope of ['namespace', 'top-level']) {
      const normalized = normalizeUserBindingEntry(entry({ source, scope }))
      assert.deepEqual(normalized.symbols, symbols)
      assert.doesNotMatch(normalized.declaration, /__ptc|eval_scope|module_export/)
      assert.doesNotThrow(() => parse(normalized.declaration, { sourceType: 'module', plugins: ['typescript'] }))
      const snapshot = createUserBindingsSnapshot({ entries: [entry({ source, scope })] })
      assert.deepEqual(normalizeUserBindingsSnapshot(snapshot), snapshot)
    }
  }
  for (const source of ['export declare enum Kind { A=1 }',
    'export declare namespace Helpers { const value:number }', 'export namespace Empty { export type T=number }']) {
    assert.throws(() => normalizeUserBindingEntry(entry({ source })), /at least one named value export/)
  }
  assert.throws(() => normalizeUserBindingEntry(entry({ source: cases[0][0] }),
    { transform: LEGACY_USER_BINDING_TRANSFORM }), /at least one named value export/)
})

test('derives bounded namespace and top-level declarations from named value exports', () => {
  const namespace = normalizeUserBindingEntry(entry({ purpose: '' }))
  assert.deepEqual(namespace.symbols, ['add', 'later', 'Counter', 'truth'])
  assert.match(namespace.declaration, /Add two values/)
  assert.match(namespace.declaration, /add\(left: number, right: number\): number/)
  assert.match(namespace.declaration, /later\(value\?: number\): Promise<unknown>/)
  assert.match(namespace.declaration, /new\(value: number\): \{ value: number; increment\(by: number\): number \}/)
  assert.doesNotMatch(namespace.declaration, /hidden|return left|this\.value/)
  assert.equal(namespace.bindings[0].name, 'helpers')

  const topLevel = normalizeUserBindingEntry(entry({
    id: 'top',
    name: '  Top Level helpers  ',
    scope: 'top-level',
    symbols: ['add', 'Counter'],
  }))
  assert.equal(topLevel.name, 'Top Level helpers')
  assert.deepEqual(topLevel.bindings.map(item => item.kind), ['function', 'class'])
  assert.match(topLevel.declaration, /declare function add/)
  assert.match(topLevel.declaration, /declare class Counter.*increment/)

  const inferred = normalizeUserBindingEntry(entry({
    id: 'shapes',
    name: 'shapes',
    source: `
export const text = \`x\`
export const count = 1
export const huge = 1n
export const none = null
export const values = [1]
export const fn = (...items: string[]) => items.length
export const shape = { ok: true, label: 'x' }
export const dynamic = { [String('x')]: 1 }
`,
  }))
  assert.match(inferred.declaration, /text: string/)
  assert.match(inferred.declaration, /count: number/)
  assert.match(inferred.declaration, /huge: bigint/)
  assert.match(inferred.declaration, /none: null/)
  assert.match(inferred.declaration, /values: unknown\[\]/)
  assert.match(inferred.declaration, /fn: \(\.\.\.items: string\[\]\) => unknown/)
  assert.match(inferred.declaration, /shape: \{ ok: boolean; label: string \}/)
  assert.match(inferred.declaration, /dynamic: Record<string, unknown>/)
})

test('binding declarations preserve ambient types and publish referenced local type closures', () => {
  const http = normalizeUserBindingEntry(entry({
    id: 'http-tools',
    name: 'httpTools',
    source: `
interface HttpOptions {
  method?: string
  signal?: AbortSignal
  headers?: Headers
}
type HttpResponse<T> = { status: number; value: T }
export async function request<T = unknown>(url: URL, options?: HttpOptions): Promise<HttpResponse<T>> {
  return { status: 200, value: undefined as T }
}
`,
  }))
  assert.match(http.declaration, /signal\?: AbortSignal/)
  assert.match(http.declaration, /headers\?: Headers/)
  assert.match(http.declaration, /url: URL/)
  assert.match(http.declaration, /export interface HttpOptions/)
  assert.match(http.declaration, /export type HttpResponse<T>/)
  assert.match(http.declaration, /options\?: __ptcBinding_[a-f0-9]{12}\.HttpOptions/)
  assert.match(http.declaration, /Promise<__ptcBinding_[a-f0-9]{12}\.HttpResponse<T>>/)
  assert.doesNotThrow(() => parse(http.declaration, { sourceType: 'module', plugins: ['typescript'] }))

  const other = normalizeUserBindingEntry(entry({
    id: 'other-tools',
    name: 'otherTools',
    source: 'interface HttpOptions { retry: boolean } export function use(value: HttpOptions): boolean { return value.retry }',
  }))
  const combined = userBindingsDeclaration(createUserBindingsSnapshot({ entries: [
    { ...entry({ id: 'http-tools', name: 'httpTools', source: http.source }) },
    { ...entry({ id: 'other-tools', name: 'otherTools', source: other.source }) },
  ] }))
  const namespaces = [...combined.matchAll(/declare namespace (__ptcBinding_[a-f0-9]{12})/g)].map(match => match[1])
  assert.equal(new Set(namespaces).size, 2)
  assert.doesNotThrow(() => parse(combined, { sourceType: 'module', plugins: ['typescript'] }))

  assert.throws(() => normalizeUserBindingEntry(entry({
    source: "import type { Stats } from 'node:fs'; export function inspect(value: Stats): string { return String(value.size) }",
  })), /imported type "Stats" cannot be represented/)
  assert.throws(() => normalizeUserBindingEntry(entry({
    source: 'namespace Local { export interface Value { ok: true } } export const value: Local = Local',
  })), /local type "Local" cannot be represented/)
})

test('binding declaration namespace markers cannot rewrite user-authored type text', () => {
  const normalized = normalizeUserBindingEntry(entry({
    source: `
type MarkerLiteral = "__ptcBindingTypes"
interface Options {
  "__ptcBindingTypes": MarkerLiteral
}
export function inspect(value: Options): MarkerLiteral { return value.__ptcBindingTypes }
`,
  }))
  assert.match(normalized.declaration, /"__ptcBindingTypes":/)
  assert.match(normalized.declaration, /= "__ptcBindingTypes"/)
  assert.match(normalized.declaration, /inspect\(value: __ptcBinding_[a-f0-9]{12}\.Options\): __ptcBinding_[a-f0-9]{12}\.MarkerLiteral/)
  assert.doesNotThrow(() => parse(normalized.declaration, { sourceType: 'module', plugins: ['typescript'] }))
})

test('binding declarations qualify representable local value queries and reject incomplete ones', () => {
  const normalized = normalizeUserBindingEntry(entry({
    source: `
class Model { value: number = 1 }
export const ModelClass: typeof Model = Model
enum Choice { First, Second }
export const Selected: typeof Choice.First = Choice.First
`,
  }))
  assert.match(normalized.declaration, /export class Model/)
  assert.match(normalized.declaration, /ModelClass: typeof __ptcBinding_[a-f0-9]{12}\.Model/)
  assert.match(normalized.declaration, /export enum Choice/)
  assert.match(normalized.declaration, /Selected: typeof __ptcBinding_[a-f0-9]{12}\.Choice\.First/)
  assert.doesNotThrow(() => parse(normalized.declaration, { sourceType: 'module', plugins: ['typescript'] }))

  assert.throws(() => normalizeUserBindingEntry(entry({
    source: 'function local(value: number): number { return value }; export const callback: typeof local = local',
  })), /local value query "local" cannot be represented/)
})

test('binding class projections include public fields and constructor parameter properties', () => {
  const normalized = normalizeUserBindingEntry(entry({
    source: `
export class HttpError extends Error {
  readonly status: number
  readonly url: string
  optional?: boolean
  static category = 'http'
  private secret: string
  protected internal: number
  constructor(status: number, public readonly body: string, private token: string) {
    super('http')
    this.status = status
    this.url = ''
    this.secret = token
    this.internal = 1
  }
  describe(): string { return this.body }
}
`,
  }))
  assert.match(normalized.declaration, /readonly status: number/)
  assert.match(normalized.declaration, /readonly url: string/)
  assert.match(normalized.declaration, /optional\?: boolean/)
  assert.match(normalized.declaration, /readonly body: string/)
  assert.match(normalized.declaration, /new\(status: number, body: string, token: string\)/)
  assert.match(normalized.declaration, /describe\(\): string/)
  assert.doesNotMatch(normalized.declaration, /category|secret|internal/)
  assert.equal((normalized.declaration.match(/readonly body: string/g) ?? []).length, 1)
  assert.doesNotThrow(() => parse(normalized.declaration, { sourceType: 'module', plugins: ['typescript'] }))
})

test('binding class projections select the last duplicate public field and its type closure', () => {
  const source = `
interface Earlier { value: number }
interface Current { value: string }
export class Result {
  readonly value: Earlier = { value: 1 }
  value: Current = { value: 's' }
}
`
  for (const scope of ['namespace', 'top-level']) {
    const normalized = normalizeUserBindingEntry(entry({ scope, source }))
    assert.match(normalized.declaration, /value: __ptcBinding_[a-f0-9]{12}\.Current/)
    assert.match(normalized.declaration, /export interface Current/)
    assert.doesNotMatch(normalized.declaration, /readonly value|export interface Earlier/)
    assert.doesNotThrow(() => parse(normalized.declaration, { sourceType: 'module', plugins: ['typescript'] }))
  }
})

test('binding class projections follow effective field, method, accessor and parameter-property shapes', () => {
  const normalized = normalizeUserBindingEntry(entry({ source: `
interface Obsolete { old: true }
interface Current { current: true }
export class Shape {
  methodThenField(): Obsolete { return { old: true } }
  methodThenField: Current = { current: true }
  fieldThenMethod: Current = { current: true }
  fieldThenMethod(): Obsolete { return { old: true } }
  get accessorThenField(): Obsolete { return { old: true } }
  accessorThenField: Current = { current: true }
  fieldThenAccessor: Current = { current: true }
  get fieldThenAccessor(): Obsolete { return { old: true } }
  duplicate(): Obsolete { return { old: true } }
  duplicate(): Current { return { current: true } }
  get paired(): Current { return { current: true } }
  set paired(value: Current) {}
  get getterThenMethod(): Obsolete { return { old: true } }
  getterThenMethod(): Current { return { current: true } }
  methodThenGetter(): Obsolete { return { old: true } }
  get methodThenGetter(): Current { return { current: true } }
  set setterThenMethod(value: Obsolete) {}
  setterThenMethod(): Current { return { current: true } }
  methodThenSetter(): Obsolete { return { old: true } }
  set methodThenSetter(value: Current) {}
  get repeated(): Obsolete { return { old: true } }
  set repeated(value: Current) {}
  get repeated(): Current { return { current: true } }
  parameterWins(): Obsolete { return { old: true } }
  constructor(public parameterWins: Current) {}
}
` }))
  const declaration = normalized.declaration
  for (const name of ['methodThenField', 'fieldThenMethod', 'accessorThenField', 'fieldThenAccessor', 'parameterWins']) {
    assert.match(declaration, new RegExp(`${name}: __ptcBinding_[a-f0-9]{12}\\.Current`))
    assert.doesNotMatch(declaration, new RegExp(`${name}\\(`))
  }
  assert.match(declaration, /duplicate\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
  assert.equal((declaration.match(/duplicate\(/g) ?? []).length, 1)
  assert.match(declaration, /get paired\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
  assert.match(declaration, /set paired\(value: __ptcBinding_[a-f0-9]{12}\.Current\)/)
  assert.match(declaration, /getterThenMethod\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
  assert.doesNotMatch(declaration, /get getterThenMethod/)
  assert.match(declaration, /get methodThenGetter\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
  assert.doesNotMatch(declaration, /(?:\{ |; )methodThenGetter\(\):/)
  assert.match(declaration, /setterThenMethod\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
  assert.doesNotMatch(declaration, /set setterThenMethod/)
  assert.match(declaration, /set methodThenSetter\(value: __ptcBinding_[a-f0-9]{12}\.Current\)/)
  assert.doesNotMatch(declaration, /methodThenSetter\(\):/)
  assert.match(declaration, /get repeated\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
  assert.match(declaration, /set repeated\(value: __ptcBinding_[a-f0-9]{12}\.Current\)/)
  assert.equal((declaration.match(/get repeated/g) ?? []).length, 1)
  assert.match(declaration, /export interface Current/)
  assert.doesNotMatch(declaration, /export interface Obsolete/)
  assert.doesNotThrow(() => parse(declaration, { sourceType: 'module', plugins: ['typescript'] }))
})

test('binding class projections retain the effective automatic accessor descriptor halves', () => {
  const normalized = normalizeUserBindingEntry(entry({ source: `
interface Obsolete { old: true }
interface Current { current: true }
export class Shape {
  accessor whole: Current
  accessor getterReplaced: Current
  get getterReplaced(): Current { return { current: true } }
  accessor setterReplaced: Current
  set setterReplaced(value: Current) {}
  accessor methodWins: Obsolete
  methodWins(): Current { return { current: true } }
  private accessor hidden: Obsolete
}
` }))
  const declaration = normalized.declaration
  assert.match(declaration, /whole: __ptcBinding_[a-f0-9]{12}\.Current/)
  assert.match(declaration, /get getterReplaced\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
  assert.match(declaration, /set getterReplaced\(value: __ptcBinding_[a-f0-9]{12}\.Current\)/)
  assert.match(declaration, /get setterReplaced\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
  assert.match(declaration, /set setterReplaced\(value: __ptcBinding_[a-f0-9]{12}\.Current\)/)
  assert.match(declaration, /methodWins\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
  assert.doesNotMatch(declaration, /hidden|export interface Obsolete/)
  assert.doesNotThrow(() => parse(declaration, { sourceType: 'module', plugins: ['typescript'] }))
})

test('binding class projections select canonical identifier, quoted and numeric property keys', () => {
  const source = `
interface Obsolete { old: true }
interface Current { current: true }
export class Shape {
  value: Obsolete = { old: true }
  "value": Current = { current: true }
  "reverse": Obsolete = { old: true }
  reverse: Current = { current: true }
  "1": Obsolete = { old: true };
  [1n]: Current = { current: true }
  "2": Obsolete = { old: true }
  2: Current = { current: true }
  3: Current = { current: true }
  0x10n: Obsolete = { old: true }
  "16": Current = { current: true }
  "17": Obsolete = { old: true }
  0x11n: Current = { current: true }
  18n: Current = { current: true }
  4: Obsolete = { old: true };
  [4]: Current = { current: true }
  callable(): Obsolete { return { old: true } }
  ["callable"]: Current = { current: true }
  get "access"(): Obsolete { return { old: true } }
  get access(): Current { return { current: true } }
  "method"(): Obsolete { return { old: true } }
  method(): Current { return { current: true } }
  "parameter": Obsolete = { old: true }
  constructor(public parameter: Current) {}
}
`
  for (const scope of ['namespace', 'top-level']) {
    const declaration = normalizeUserBindingEntry(entry({ scope, source })).declaration
    for (const name of ['value', 'reverse', 'parameter', 'callable']) {
      assert.match(declaration, new RegExp(`(?:"${name}"|${name}): __ptcBinding_[a-f0-9]{12}\\.Current`))
      assert.equal((declaration.match(new RegExp(`(?:^|[;{]\\s*)(?:"${name}"|${name}):`, 'g')) ?? []).length, 1)
    }
    for (const key of ['1', '2', '3', '4', '16', '17', '18']) {
      assert.match(declaration, new RegExp(`"${key}": __ptcBinding_[a-f0-9]{12}\\.Current`))
      assert.equal((declaration.match(new RegExp(`"${key}":`, 'g')) ?? []).length, 1)
    }
    assert.match(declaration, /get access\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
    assert.match(declaration, /method\(\): __ptcBinding_[a-f0-9]{12}\.Current/)
    assert.doesNotMatch(declaration, /export interface Obsolete/)
    assert.doesNotThrow(() => parse(declaration, { sourceType: 'module', plugins: ['typescript'] }))
    const fileName = `canonical-class-keys-${scope}.d.ts`
    const options = { noEmit: true, strict: true, target: ts.ScriptTarget.ESNext }
    const host = ts.createCompilerHost(options)
    const originalGetSourceFile = host.getSourceFile.bind(host)
    host.getSourceFile = (requested, languageVersion, onError, shouldCreateNewSourceFile) => requested === fileName
      ? ts.createSourceFile(fileName, declaration, languageVersion, true, ts.ScriptKind.TS)
      : originalGetSourceFile(requested, languageVersion, onError, shouldCreateNewSourceFile)
    host.fileExists = requested => requested === fileName || ts.sys.fileExists(requested)
    host.readFile = requested => requested === fileName ? declaration : ts.sys.readFile(requested)
    const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([fileName], options, host))
      .filter(diagnostic => diagnostic.file?.fileName === fileName)
    assert.deepEqual(diagnostics.map(diagnostic => diagnostic.code), [])
  }
})

test('binding class projection rejects dynamic computed keys whose collisions are unknown', () => {
  for (const scope of ['namespace', 'top-level']) {
    assert.throws(() => normalizeUserBindingEntry(entry({ scope, source: `
const key = 'value'
export class Shape {
  value(): number { return 1 }
  [key]: string = 'actual'
}
` })), /computed class member key cannot be represented/)
  }
})

test('binding class projections retain public abstract methods and accessors', () => {
  const normalized = normalizeUserBindingEntry(entry({
    source: `
interface Input { value: string }
interface Result { ok: boolean }
export abstract class Service {
  abstract read(input: Input): Result
  abstract optional?(input: Input): Result
  abstract get status(): Result
  abstract set status(value: Result)
  get label(): string { return '' }
  set label(value: string | URL) {}
  protected abstract hidden(): void
  static create(): Service { throw new Error() }
}
`,
  }))
  assert.match(normalized.declaration, /read\(input: __ptcBinding_[a-f0-9]{12}\.Input\): __ptcBinding_[a-f0-9]{12}\.Result/)
  assert.match(normalized.declaration, /optional\?\(input: __ptcBinding_[a-f0-9]{12}\.Input\): __ptcBinding_[a-f0-9]{12}\.Result/)
  assert.match(normalized.declaration, /get status\(\): __ptcBinding_[a-f0-9]{12}\.Result/)
  assert.match(normalized.declaration, /set status\(value: __ptcBinding_[a-f0-9]{12}\.Result\)/)
  assert.match(normalized.declaration, /get label\(\): string/)
  assert.match(normalized.declaration, /set label\(value: string \| URL\)/)
  assert.doesNotMatch(normalized.declaration, /hidden|create/)
  assert.doesNotThrow(() => parse(normalized.declaration, { sourceType: 'module', plugins: ['typescript'] }))
})

test('binding class projections retain heritage and abstract construction semantics', () => {
  const normalized = normalizeUserBindingEntry(entry({
    source: `
class Root<T> { root(value: T): T { return value } }
abstract class Base<T> extends Root<T> { abstract read(): T }
export abstract class Service extends Base<string> { abstract write(value: string): void }
export class HttpFailure extends Error { readonly status: number = 500 }
`,
  }))
  const namespace = normalized.declaration.match(/declare namespace (__ptcBinding_[a-f0-9]{12})/)?.[1]
  assert.ok(namespace)
  assert.match(normalized.declaration, /export class Root<T>/)
  assert.match(normalized.declaration, new RegExp(`export abstract class Base<T> extends ${namespace}\\.Root<T>`))
  assert.match(normalized.declaration, new RegExp(`Service: abstract new\\(\\.\\.\\.args: unknown\\[\\]\\) => ${namespace}\\.Base<string>`))
  assert.match(normalized.declaration, /HttpFailure: \{ new\(\.\.\.args: unknown\[\]\): Error & \{ readonly status: number \} \}/)

  const fileName = 'binding-interface.d.ts'
  const options = { noEmit: true, strict: true, target: ts.ScriptTarget.ESNext }
  const host = ts.createCompilerHost(options)
  const originalGetSourceFile = host.getSourceFile.bind(host)
  host.getSourceFile = (requested, languageVersion, onError, shouldCreateNewSourceFile) => requested === fileName
    ? ts.createSourceFile(fileName, normalized.declaration, languageVersion, true, ts.ScriptKind.TS)
    : originalGetSourceFile(requested, languageVersion, onError, shouldCreateNewSourceFile)
  host.fileExists = requested => requested === fileName || ts.sys.fileExists(requested)
  host.readFile = requested => requested === fileName ? normalized.declaration : ts.sys.readFile(requested)
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([fileName], options, host))
    .filter(diagnostic => diagnostic.file?.fileName === fileName)
  assert.deepEqual(diagnostics.map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')), [])

  assert.throws(() => normalizeUserBindingEntry(entry({
    source: "import { EventEmitter } from 'node:events'; export class Events extends EventEmitter {}",
  })), /imported class "EventEmitter" cannot be represented/)
  assert.throws(() => normalizeUserBindingEntry(entry({
    source: 'const createBase = () => class {}; export class Value extends createBase() {}',
  })), /class heritage cannot be represented/)
  assert.throws(() => normalizeUserBindingEntry(entry({
    source: 'enum Base { Value }; export class Derived extends Base {}',
  })), /local class base "Base" cannot be represented/)
  assert.throws(() => normalizeUserBindingEntry(entry({
    source: 'const Base = class {}; export class Derived extends Base {}',
  })), /local class base "Base" cannot be represented/)
})

test('keeps generic declarations scoped and qualifies source-local type references', () => {
  const namespace = normalizeUserBindingEntry(entry({
    id: 'generic-namespace',
    name: 'genericHelpers',
    source: [
      'type PrivateOptions = { prefix: string }',
      'interface PrivateResult { value: string }',
      'export function identity<T>(value: T): T { return value }',
      'export function configure<T extends PrivateOptions>(value: T): PrivateResult {',
      '  return { value: value.prefix }',
      '}',
      'export function combine(left: PrivateOptions, right: PrivateResult): [PrivateOptions, PrivateResult] {',
      '  return [left, right]',
      '}',
      'export function clone<T>(value: T): { [K in keyof T]: T[K] } { return value }',
      'export function unwrap<T>(value: T): T extends Promise<infer U> ? U : T { return value as never }',
      "export const imported: import('node:path').PlatformPath = {} as never",
      'export const math: typeof Math = Math',
      'export class Box<T> {',
      '  constructor(public value: T) {}',
      '  map<U>(project: (value: T) => U): Box<U> { return new Box(project(this.value)) }',
      '}',
    ].join('\n'),
  }))
  assert.match(namespace.declaration, /identity<T>\(value: T\): T/)
  assert.match(namespace.declaration, /export type PrivateOptions = \{ prefix: string \}/)
  assert.match(namespace.declaration, /export interface PrivateResult \{ value: string \}/)
  assert.match(namespace.declaration, /configure<T extends __ptcBinding_[a-f0-9]{12}\.PrivateOptions>\(value: T\): __ptcBinding_[a-f0-9]{12}\.PrivateResult/)
  assert.match(namespace.declaration, /combine\(left: __ptcBinding_[a-f0-9]{12}\.PrivateOptions, right: __ptcBinding_[a-f0-9]{12}\.PrivateResult\)/)
  assert.match(namespace.declaration, /clone<T>\(value: T\): \{ \[K in keyof T\]: T\[K\] \}/)
  assert.match(namespace.declaration, /unwrap<T>\(value: T\): T extends Promise<infer U> \? U : T/)
  assert.match(namespace.declaration, /imported: import\('node:path'\)\.PlatformPath/)
  assert.match(namespace.declaration, /math: typeof Math/)
  assert.match(namespace.declaration, /new<T>\(value: T\): \{ value: T; map<U>\(project: \(value: T\) => U\): __ptcBinding_[a-f0-9]{12}\.Box<U> \}/)
  assert.doesNotThrow(() => parse(namespace.declaration, {
    sourceType: 'module',
    plugins: ['typescript'],
  }))

  const topLevel = normalizeUserBindingEntry(entry({
    id: 'generic-top-level',
    name: 'Generic exports',
    scope: 'top-level',
    source: [
      'type Hidden = { value: string }',
      'export const transform: <T>(value: T) => T = value => value',
      'export class Holder<T extends Hidden> {',
      '  constructor(public value: T) {}',
      '  read(): T { return this.value }',
      '}',
    ].join('\n'),
  }))
  assert.match(topLevel.declaration, /declare const transform: <T>\(value: T\) => T/)
  assert.match(topLevel.declaration, /export type Hidden = \{ value: string \}/)
  assert.match(topLevel.declaration, /declare class Holder<T extends __ptcBinding_[a-f0-9]{12}\.Hidden>/)
  assert.match(topLevel.declaration, /value: T/)
  assert.match(topLevel.declaration, /read\(\): T/)
  assert.doesNotThrow(() => parse(topLevel.declaration, {
    sourceType: 'module',
    plugins: ['typescript'],
  }))

  assert.throws(() => normalizeUserBindingEntry(entry({
    id: 'shadowed-global-types',
    name: 'shadowedGlobalTypes',
    source: [
      "import type { PathLike as Array } from 'node:fs'",
      'type Promise<T> = { localPromise: T }',
      'interface Record<K, V> { localRecord: [K, V] }',
      'class Map<K, V> {}',
      'export function inspect(value: Promise<string>): Record<string, Map<string, number>> {',
      '  return value as never',
      '}',
      'export function imported(value: Array): Array { return value }',
      'export function preserve<Promise>(value: Promise): Promise { return value }',
    ].join('\n'),
  })), /imported type "Array" cannot be represented/)

  const shadowedGlobals = normalizeUserBindingEntry(entry({
    id: 'local-shadowed-global-types',
    name: 'localShadowedGlobalTypes',
    source: [
      'type Promise<T> = { localPromise: T }',
      'interface Record<K, V> { localRecord: [K, V] }',
      'class Map<K, V> {}',
      'export function inspect(value: Promise<string>): Record<string, Map<string, number>> {',
      '  return value as never',
      '}',
      'export function preserve<Promise>(value: Promise): Promise { return value }',
    ].join('\n'),
  }))
  assert.match(shadowedGlobals.declaration, /localPromise: T/)
  assert.match(shadowedGlobals.declaration, /localRecord: \[K, V\]/)
  assert.match(shadowedGlobals.declaration, /preserve<Promise>\(value: Promise\): Promise/)
})

test('removes source comments from model-visible type annotations', () => {
  const raw = entry({
    source: `
export function inspect(
  value: string | /* private implementation note */ number,
  mode: '/* literal type text */',
): // hidden return note
boolean { return Boolean(value && mode) }
`,
    symbols: ['inspect'],
  })
  const normalized = normalizeUserBindingEntry(raw)
  assert.doesNotMatch(normalized.declaration, /private implementation note|hidden return note/)
  assert.match(normalized.declaration, /'\/\* literal type text \*\/'/)
  const context = userBindingsConfiguredContext(createUserBindingsSnapshot({ entries: [raw] }))
  assert.doesNotMatch(context.text, /private implementation note|hidden return note/)
})

test('keeps namespace member names separate from reserved top-level bindings', () => {
  const namespace = normalizeUserBindingEntry(entry({
    source: 'export function fetch(value: string) { return value }',
    symbols: ['fetch'],
  }))
  assert.match(namespace.declaration, /fetch\(value: string\)/)
  assert.throws(() => normalizeUserBindingEntry({
    ...entry({ scope: 'top-level', source: 'export const process = 1', symbols: ['process'] }),
  }), /reserved REPL binding/)
  assert.throws(() => normalizeUserBindingEntry(entry({ name: 'tools' })), /reserved REPL binding/)
  assert.throws(() => normalizeUserBindingEntry(entry({ name: 'x'.repeat(129) })), /at most 128/)
})

test('rejects malformed entries, unsupported exports, conflicts, and source budgets', () => {
  const invalidEntries = [
    [null, /must be an object/],
    [{ ...entry(), extra: true }, /invalid binding entry field/],
    [entry({ id: '' }), /binding id/],
    [entry({ name: 'not-valid-name' }), /valid JavaScript identifier/],
    [entry({ scope: 'top-level', name: 1 }), /name must be a string/],
    [entry({ scope: 'top-level', name: '   ' }), /name must contain/],
    [entry({ scope: 'top-level', name: 'x'.repeat(129) }), /name must contain/],
    [entry({ scope: 'other' }), /namespace or top-level/],
    [entry({ source: '' }), /must contain/],
    [entry({ enabled: 'yes' }), /must be a boolean/],
    [entry({ purpose: 1 }), /must be a string/],
    [entry({ purpose: 'x'.repeat(241) }), /must not exceed/],
    [entry({ symbols: 'add' }), /must be an array/],
    [entry({ symbols: ['add', 'add'] }), /duplicated/],
    [entry({ symbols: ['missing'] }), /not a named value export/],
    [entry({ source: 'export default 1' }), /named exports only/],
    [entry({ source: 'export * from "node:path"' }), /named exports only/],
    [entry({ source: 'export { join } from "node:path"' }), /cannot re-export/],
    [entry({ source: 'export type X = string' }), /at least one named value export/],
    [entry({ source: 'export { missing }' }), /could not be parsed|has no local value declaration/],
    [entry({ source: 'export const {' }), /could not be parsed/],
    [entry({ source: `export const value = 1/*${'x'.repeat(65 * 1024)}*/` }), /1-65536/],
  ]
  for (const [value, pattern] of invalidEntries) assert.throws(() => normalizeUserBindingEntry(value), pattern)
  assert.match(normalizeUserBindingEntry({
    ...entry(), source: 'const value = 1; export { value as renamed }', symbols: ['renamed'],
  }).declaration, /renamed/)
  assert.match(normalizeUserBindingEntry({
    ...entry(), source: 'export const value = Symbol()',
  }).declaration, /value: unknown/)
  assert.match(normalizeUserBindingEntry({
    ...entry(), source: 'export const value = { nested: { deep: { value: 1 } } }',
  }).declaration, /value: \{ nested: \{ deep: \{ value: unknown \} \} \}/)
  const destructured = normalizeUserBindingEntry({
    ...entry(), source: 'export const { value, ...rest } = { value: 1, other: 2 }', symbols: ['value', 'rest'],
  })
  assert.deepEqual(destructured.symbols, ['value', 'rest'])
  assert.match(destructured.declaration, /value: unknown/)
  assert.match(destructured.declaration, /rest: unknown/)
  assert.match(normalizeUserBindingEntry({
    ...entry(), source: 'export const [first] = [1]', symbols: ['first'],
  }).declaration, /first: unknown/)

  assert.throws(() => normalizeUserBindingsDocument(null), /must be an object/)
  assert.throws(() => normalizeUserBindingsDocument({ entries: [], extra: true }), /invalid bindings document field/)
  assert.throws(() => normalizeUserBindingsDocument({ entries: 'no' }), /at most 64/)
  assert.throws(() => normalizeUserBindingsDocument({ entries: Array(65).fill(entry()) }), /at most 64/)
  assert.throws(() => normalizeUserBindingsDocument({ entries: [entry(), entry()] }), /duplicated/)
  assert.throws(() => normalizeUserBindingsDocument({ entries: [
    entry({ id: 'one' }),
    entry({ id: 'two' }),
  ] }), /conflicts between entries/)
  const largeEntries = Array.from({ length: 5 }, (_, index) => entry({
    id: `large-${index}`,
    name: `large${index}`,
    enabled: false,
    source: `export const value${index} = 1/*${'x'.repeat(60 * 1024)}*/`,
  }))
  assert.throws(() => normalizeUserBindingsDocument({ entries: largeEntries }), /character document limit/)
  const declarationHeavy = Array.from({ length: 64 }, (_, index) => entry({
    id: `decl-${index}`,
    name: `decl${index}`,
    enabled: true,
    purpose: 'p'.repeat(240),
    source: `export const value${index} = 1`,
  }))
  assert.throws(() => createUserBindingsSnapshot({ entries: declarationHeavy }), /model-context limit/)
})

test('validates snapshots from source and rejects altered derived evidence', () => {
  const disabled = entry({ id: 'off', name: 'off', enabled: false })
  const snapshot = createUserBindingsSnapshot({ entries: [entry(), disabled] }, 4)
  assert.equal(snapshot.entries.length, 1)
  assert.equal(normalizeUserBindingsSnapshot(snapshot).fingerprint, snapshot.fingerprint)
  assert.equal(userBindingsDeclaration(snapshot), snapshot.entries[0].declaration)
  assert.match(userBindingsConfiguredContext(snapshot).text, /Binding: helpers/)
  assert.equal(userBindingCatalogEntries(snapshot)[0].entryId, 'helpers')

  const selected = selectUserBindingsSnapshot(snapshot, new Set(['helpers']))
  assert.equal(selected.entries.length, 1)
  assert.equal(selected.entries[0].id, 'helpers')
  const empty = selectUserBindingsSnapshot(snapshot, new Set())
  assert.equal(empty.entries.length, 0)
  assert.equal(userBindingsConfiguredContext(empty), undefined)
  assert.throws(() => createUserBindingsSnapshot({ entries: [] }, -1), /revision/)

  const malformed = [
    null,
    { ...snapshot, version: 3 },
    { ...snapshot, transform: undefined },
    { ...snapshot, transform: 'amaro@unknown' },
    { ...snapshot, fingerprint: 'bad' },
    { ...snapshot, entries: [null] },
    { ...snapshot, entries: [{ ...snapshot.entries[0], extra: true }] },
    { ...snapshot, entries: [{ ...snapshot.entries[0], declaration: 'declare const forged: true' }] },
    { ...snapshot, entries: [{ ...snapshot.entries[0], bindings: null }] },
    { ...snapshot, entries: [{ ...snapshot.entries[0], bindings: [{ ...snapshot.entries[0].bindings[0], kind: 'bad' }] }] },
    { ...snapshot, entries: [{ ...snapshot.entries[0], enabled: false }] },
    { ...snapshot, fingerprint: '0'.repeat(64) },
  ]
  for (const value of malformed) assert.throws(() => normalizeUserBindingsSnapshot(value))

  const sourceHeavy = Array.from({ length: 5 }, (_, index) => (
    createUserBindingsSnapshot({ entries: [entry({
      id: `source-${index}`,
      name: `source${index}`,
      source: `export const value${index} = 1/*${'x'.repeat(60 * 1024)}*/`,
    })] }).entries[0]
  ))
  assert.throws(
    () => normalizeUserBindingsSnapshot(snapshotWire(sourceHeavy)),
    /character document limit/,
  )

  const declarationHeavy = Array.from({ length: 64 }, (_, index) => (
    createUserBindingsSnapshot({ entries: [entry({
      id: `declaration-${index}`,
      name: `declaration${index}`,
      purpose: 'p'.repeat(240),
      source: `export const value${index} = 1`,
    })] }).entries[0]
  ))
  assert.throws(
    () => normalizeUserBindingsSnapshot(snapshotWire(declarationHeavy)),
    /model-context limit/,
  )
})

test('preserves empty legacy snapshots but refuses unproved historical transforms', () => {
  const empty = snapshotWire([], 7, true)
  assert.deepEqual(normalizeUserBindingsSnapshot(empty), empty)
  assert.deepEqual(selectUserBindingsSnapshot(empty, []), empty)
  assert.deepEqual(withUserBindingsSnapshot({}, empty)[USER_BINDINGS_META_KEY], empty)
  assert.throws(() => normalizeUserBindingsSnapshot({ ...empty, transform: USER_BINDING_TRANSFORM }), /invalid user binding snapshot field/)
  const legacy = snapshotWire([normalizeUserBindingEntry(entry())], 7, true)
  assert.throws(() => normalizeUserBindingsSnapshot(legacy), /historical TypeScript transform/)
  assert.throws(() => normalizeUserBindingsSnapshot({ ...legacy, version: 2, transform: USER_BINDING_TRANSFORM }), /fingerprint/)
  const current = createUserBindingsSnapshot({ entries: [entry()] }, 7)
  assert.notEqual(current.fingerprint, legacy.fingerprint)
  assert.equal(current.transform, USER_BINDING_TRANSFORM)
  const selected = selectUserBindingsSnapshot(current, [])
  assert.equal(selected.transform, current.transform)
  assert.deepEqual(normalizeUserBindingsSnapshot(selected), selected)
  assert.throws(() => normalizeUserBindingsSnapshot({ ...current, version: 1 }), /invalid user binding snapshot field/)
})

test('round-trips stored documents and private result metadata without trusting identity', () => {
  const document = storedUserBindingsDocument({ entries: [entry()] })
  assert.deepEqual(Object.keys(document.entries[0]), [
    'id', 'name', 'scope', 'symbols', 'purpose', 'enabled', 'source',
  ])
  const snapshot = createUserBindingsSnapshot(document, 2)
  const metadata = withUserBindingsSnapshot({ existing: true }, snapshot)
  assert.equal(metadata.existing, true)
  assert.equal(userBindingsSnapshotFromMeta(metadata).fingerprint, snapshot.fingerprint)
  assert.equal(userBindingsSnapshotFromMeta({}), undefined)
  assert.equal(userBindingsSnapshotsEqual(snapshot, structuredClone(snapshot)), true)
  assert.equal(userBindingsSnapshotsEqual(snapshot, undefined), false)
  assert.equal(userBindingsSnapshotsEqual(undefined, undefined), true)
  assert.equal(userBindingsSnapshotsEqual(snapshot, { ...snapshot, fingerprint: 'x' }), false)
  assert.equal(withUserBindingsSnapshot('legacy', snapshot).value, 'legacy')
  assert.ok(Object.hasOwn(metadata, USER_BINDINGS_META_KEY))
})

test('injects the model prompt independently of the existing source-derived interface', () => {
  const modelContext = {
    includeDeclaration: true,
    instructions: 'Use helpers.add for addition.\nKeep arguments in the same unit.',
  }
  const snapshot = createUserBindingsSnapshot({ entries: [entry({ modelContext })] }, 7)
  const normalized = snapshot.entries[0]
  assert.match(normalized.declaration, /later\(/)
  assert.equal(normalized.modelContext.includeDeclaration, true)
  assert.deepEqual(storedUserBindingsDocument(snapshot).entries[0].modelContext, modelContext)
  assert.deepEqual(selectUserBindingsSnapshot(snapshot, ['helpers']), snapshot)
  assert.deepEqual(normalizeUserBindingsSnapshot(structuredClone(snapshot)), snapshot)
  assert.throws(() => normalizeUserBindingsSnapshot({ ...snapshot, entries: [{
    ...normalized, modelContext: { ...modelContext, instructions: 'changed' },
  }] }), /does not match its source/)
  const prompt = userBindingsConfiguredContext(snapshot)
  assert.match(prompt.text, /Use helpers.add/)
  assert.ok(prompt.text.includes(normalized.declaration))
  assert.doesNotMatch(prompt.text, /return left|successfully activated/)
  assert.equal(userBindingsConfiguredContext(createUserBindingsSnapshot({ entries: [entry({ modelContext })] }, 8)).text, prompt.text)
  const promptOnly = createUserBindingsSnapshot({ entries: [entry({ modelContext: { ...modelContext, includeDeclaration: false } })] })
  assert.match(userBindingsConfiguredContext(promptOnly).text, /Use helpers.add/)
  assert.doesNotMatch(userBindingsConfiguredContext(promptOnly).text, /declare const helpers|later\(/)
  const hidden = createUserBindingsSnapshot({ entries: [entry({ modelContext: { includeDeclaration: false, instructions: '' } })] })
  assert.equal(hidden.entries.length, 1)
  assert.equal(userBindingsConfiguredContext(hidden), undefined)
  assert.equal(userBindingsConfiguredContext(createUserBindingsSnapshot({ entries: [] })), undefined)
  const automatic = createUserBindingsSnapshot({ entries: [entry({ modelContext: {} })] })
  assert.deepEqual(automatic.entries[0].modelContext, { includeDeclaration: true, instructions: '' })
  assert.match(userBindingsConfiguredContext(automatic).text, /later\(/)
  const another = entry({ id: 'another', name: 'another' })
  assert.equal(userBindingsConfiguredContext(createUserBindingsSnapshot({ entries: [entry(), another] })).text,
    userBindingsConfiguredContext(createUserBindingsSnapshot({ entries: [another, entry()] })).text)
})

test('rejects malformed and oversized model prompt settings', () => {
  for (const modelContext of [null, [], { includeDeclaration: 'yes' }, { enabled: 'yes' }, { extra: true },
    { instructions: 1 }, { instructions: 'x'.repeat(4097) },
    { declaration: 1 }, { declaration: 'x'.repeat(8193) }]) {
    assert.throws(() => normalizeUserBindingEntry(entry({ modelContext })), undefined, JSON.stringify(modelContext))
  }
  const heavy = Array.from({ length: 5 }, (_, index) => entry({
    id: `doc-${index}`, name: `doc${index}`, source: 'export const value = 1',
    modelContext: { instructions: 'x'.repeat(4096) },
  }))
  assert.throws(() => createUserBindingsSnapshot({ entries: heavy }), /model-context limit/)
})

test('reads previously saved model metadata without reusing custom declarations or changing fingerprints', () => {
  for (const modelContext of [{ enabled: true, declaration: 'declare const helpers: never', instructions: 'Use helpers.add.' },
    { enabled: false }, { declaration: '' }, { enabled: false, includeDeclaration: true, instructions: 'Use helpers.add.' }]) {
    const snapshot = createUserBindingsSnapshot({ entries: [entry({ modelContext })] })
    assert.deepEqual(normalizeUserBindingsSnapshot(structuredClone(snapshot)), snapshot)
    const prompt = userBindingsConfiguredContext(snapshot)
    if (modelContext.enabled === false && modelContext.includeDeclaration === undefined) {
      assert.equal(prompt, undefined)
    } else {
      assert.match(prompt.text, /later\(/)
      assert.doesNotMatch(prompt.text, /declare const helpers: never/)
    }
  }
})
