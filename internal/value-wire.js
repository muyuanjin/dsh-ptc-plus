import { types } from 'node:util'
import { assertFields, isRecord } from './record-utils.js'
import { runtimeIntrinsics as internal } from './runtime-intrinsics.js'
import {
  VALUE_CODEC,
  DEFAULT_VALUE_LIMITS,
  VALUE_ENVELOPE_FIELDS as ENVELOPE_FIELDS,
  VALUE_OBJECT_FIELDS as OBJECT_NODE_FIELDS,
  VALUE_ARRAY_FIELDS as ARRAY_NODE_FIELDS,
  VALUE_UNDEFINED_FIELDS as UNDEFINED_FIELDS,
  VALUE_NUMBER_FIELDS as NUMBER_FIELDS,
  VALUE_BIGINT_FIELDS as BIGINT_FIELDS,
  VALUE_REFERENCE_FIELDS as REFERENCE_FIELDS,
} from './value-wire-schema.js'

export { VALUE_CODEC, DEFAULT_VALUE_LIMITS } from './value-wire-schema.js'
const { Object, Reflect, Array, Map, Set, WeakMap, WeakSet, TypeError,
  isArray, numberIsFinite, numberIsNaN, numberIsSafeInteger, toBigInt,
  toNumber, toString, regexpTest, mapGet, mapHas, mapSet, setHas, setAdd,
  setDelete, weakMapGet, weakMapSet, weakSetHas, weakSetAdd,
  appendArray, popArray, join } = internal
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const intrinsicFunctionToString = Function.prototype.toString
const reflectApply = Reflect.apply
const bufferByteLength = internal.bufferByteLength
const jsonStringify = JSON.stringify
const { isProxy, isDate, isMap, isSet, isRegExp, isAnyArrayBuffer, isTypedArray,
  isDataView, isNativeError, isPromise, isWeakMap, isWeakSet } = types
const encodingFailures = new WeakMap()

function limitsOf(options = {}) {
  const limits = { ...DEFAULT_VALUE_LIMITS, ...options }
  const entries = Object.entries(limits)
  for (let index = 0; index < entries.length; index += 1) {
    const name = entries[index][0]
    const value = entries[index][1]
    if (!numberIsSafeInteger(value) || value < 1) throw new TypeError(`invalid PTC value limit ${name}`)
  }
  return limits
}

function hasIntrinsicConstructor(prototype, name) {
  if (isProxy(prototype)) return false
  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value
  if (typeof constructor !== 'function' || isProxy(constructor)) return false
  return Object.getOwnPropertyDescriptor(constructor, 'name')?.value === name
    && Object.getOwnPropertyDescriptor(constructor, 'prototype')?.value === prototype
    && reflectApply(intrinsicFunctionToString, constructor, []) === `function ${name}() { [native code] }`
}

function isIntrinsicObjectPrototype(value) {
  return !isProxy(value) && Object.getPrototypeOf(value) === null && hasIntrinsicConstructor(value, 'Object')
}

function plainObjectPrototype(value) {
  const prototype = Object.getPrototypeOf(value)
  if (prototype === null) return 'null'
  if (typeof prototype === 'object' && isIntrinsicObjectPrototype(prototype)) return 'object'
  return undefined
}

function hasPlainArrayPrototype(value) {
  const prototype = Object.getPrototypeOf(value)
  if (!isArray(prototype) || !hasIntrinsicConstructor(prototype, 'Array')) return false
  const objectPrototype = Object.getPrototypeOf(prototype)
  return objectPrototype !== null && typeof objectPrototype === 'object'
    && isIntrinsicObjectPrototype(objectPrototype)
}

function invalid(path, detail, kind = 'shape', legacyDetail = detail, legacyMessage = `value at ${path} is not PTC Value V1: ${legacyDetail}`) {
  const error = new TypeError(`value at ${path} is not PTC Value V1: ${detail}`)
  weakMapSet(encodingFailures, error, { kind, path, detail, legacyMessage })
  throw error
}

/** Brand checks do not read constructor, toStringTag, getters, or Proxy traps. */
function unsupportedObject(value) {
  if (isProxy(value)) return 'Proxy'
  if (isDate(value)) return 'Date'
  if (isMap(value)) return 'Map'
  if (isSet(value)) return 'Set'
  if (isRegExp(value)) return 'RegExp'
  if (isAnyArrayBuffer(value)) return 'ArrayBuffer/SharedArrayBuffer'
  if (isTypedArray(value)) return 'TypedArray/Buffer'
  if (isDataView(value)) return 'DataView'
  if (isNativeError(value)) return 'Error'
  if (isPromise(value)) return 'Promise'
  if (isWeakMap(value)) return 'WeakMap'
  if (isWeakSet(value)) return 'WeakSet'
  return 'unknown prototype'
}

export function valueEncodingFailure(error) {
  return weakMapGet(encodingFailures, error)
}

export function valueEncodingHelp(failure) {
  return failure?.kind === 'budget'
    ? 'reduce the transferred graph to fit the reported value budget'
    : 'select needed data explicitly as supported primitives, plain objects or arrays; keep unsupported live values in bindings (Date: explicit ISO text or timestamp; Map/Set: explicit entries or values); do not JSON.stringify a graph containing BigInt'
}

/** Only codec-owned failures acquire boundary facts; owner exceptions remain untouched. */
export function encodeValueAtBoundary(value, options, boundary, projectNode) {
  try {
    return encodeValue(value, options, projectNode)
  } catch (error) {
    const failure = valueEncodingFailure(error)
    if (failure === undefined) throw error
    const fact = boundary === 'parameter'
      ? 'program binding parameter was not dispatched'
      : 'program binding call completed, but its result could not be transferred; external effects may already have occurred; do not repeat the operation solely to obtain its result'
    const wrapped = new TypeError(`${fact}: ${error.message}; ${valueEncodingHelp(failure)}`)
    weakMapSet(encodingFailures, wrapped, failure)
    throw wrapped
  }
}

function stringBytes(value) {
  return bufferByteLength(value, 'utf8')
}

/** Encode one supported JavaScript graph into the project-owned JSON-safe wire. */
export function encodeValue(value, options = {}, projectNode) {
  const limits = limitsOf(options)
  const seen = new WeakMap()
  const pending = []
  const nodes = []
  let edgeCount = 0
  let arraySlotCount = 0
  let textBytes = 0

  const accountText = (text, path) => {
    textBytes += stringBytes(text)
    if (textBytes > limits.maxStringBytes) invalid(path, `string budget exceeds ${limits.maxStringBytes} bytes`, 'budget')
  }

  const atom = (current, path) => {
    if (current === null || typeof current === 'boolean') return current
    if (typeof current === 'string') {
      accountText(current, path)
      return current
    }
    if (typeof current === 'number') {
      if (numberIsNaN(current)) return { tag: 'number', value: 'nan' }
      if (current === Infinity) return { tag: 'number', value: 'infinity' }
      if (current === -Infinity) return { tag: 'number', value: '-infinity' }
      if (Object.is(current, -0)) return { tag: 'number', value: '-0' }
      return current
    }
    if (current === undefined) return { tag: 'undefined' }
    if (typeof current === 'bigint') {
      const text = toString(current)
      const digits = text[0] === '-' ? text.length - 1 : text.length
      if (digits > limits.maxBigIntDigits) invalid(path, `BigInt exceeds ${limits.maxBigIntDigits} digits`, 'budget')
      accountText(text, path)
      return { tag: 'bigint', value: text }
    }
    if (typeof current !== 'object') invalid(path, typeof current, 'unsupported')
    const prior = weakMapGet(seen, current)
    if (prior !== undefined) return { tag: 'reference', index: prior }
    if (nodes.length >= limits.maxNodes) invalid(path, `node budget exceeds ${limits.maxNodes}`, 'budget')
    const index = nodes.length
    weakMapSet(seen, current, index)
    appendArray(nodes, undefined)
    appendArray(pending, { value: current, index, path })
    return { tag: 'reference', index }
  }

  const root = atom(value, '$')
  for (let cursor = 0; cursor < pending.length; cursor += 1) {
    const item = pending[cursor]
    // Project after assigning identity so aliases and cycles share one node.
    const current = projectNode?.(item.value, item.index) ?? item.value
    if (isArray(current)) {
      if (!hasPlainArrayPrototype(current)) invalid(item.path, 'non-plain array')
      if (current.length > limits.maxArrayLength) invalid(item.path, `array length exceeds ${limits.maxArrayLength}`, 'budget')
      arraySlotCount += current.length
      if (arraySlotCount > limits.maxArrayLength) {
        invalid(item.path, `array slot budget exceeds ${limits.maxArrayLength}`, 'budget')
      }
      const entries = []
      const keys = Reflect.ownKeys(current)
      for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
        const key = keys[keyIndex]
        if (key === 'length') continue
        if (typeof key !== 'string' || !regexpTest(/^(0|[1-9][0-9]*)$/, key)) {
          invalid(item.path, 'array has a symbol or non-index property')
        }
        const index = toNumber(key)
        if (!numberIsSafeInteger(index) || index >= current.length) invalid(`${item.path}[${key}]`, 'invalid array index')
        const descriptor = Object.getOwnPropertyDescriptor(current, key)
        if (descriptor === undefined || !Object.hasOwn(descriptor, 'value') || descriptor.enumerable !== true) {
          invalid(`${item.path}[${key}]`, 'array index must be an enumerable data property')
        }
        edgeCount += 1
        if (edgeCount > limits.maxEdges) invalid(item.path, `edge budget exceeds ${limits.maxEdges}`, 'budget')
        appendArray(entries, [index, atom(descriptor.value, `${item.path}[${key}]`)])
      }
      nodes[item.index] = { type: 'array', length: current.length, entries }
      continue
    }

    const prototype = plainObjectPrototype(current)
    if (prototype === undefined) invalid(item.path, `non-plain object (${unsupportedObject(current)})`, 'unsupported', 'non-plain object')
    const entries = []
    const keys = Reflect.ownKeys(current)
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
      const key = keys[keyIndex]
      if (typeof key !== 'string') invalid(item.path, 'object has a symbol key')
      const descriptor = Object.getOwnPropertyDescriptor(current, key)
      if (descriptor === undefined || !Object.hasOwn(descriptor, 'value') || descriptor.enumerable !== true) {
        invalid(`${item.path}.${key}`, 'object property must be an enumerable data property')
      }
      accountText(key, `${item.path}.${key}`)
      edgeCount += 1
      if (edgeCount > limits.maxEdges) invalid(item.path, `edge budget exceeds ${limits.maxEdges}`, 'budget')
      appendArray(entries, [key, atom(descriptor.value, `${item.path}.${key}`)])
    }
    nodes[item.index] = { type: 'object', prototype, entries }
  }
  return { codec: VALUE_CODEC, root, nodes }
}

function validateAtom(atom, nodeCount, limits, budget, path) {
  if (atom === null || typeof atom === 'boolean') return atom
  if (typeof atom === 'string') {
    budget.textBytes += stringBytes(atom)
    if (budget.textBytes > limits.maxStringBytes) throw new TypeError('PTC value string budget exceeded')
    return atom
  }
  if (typeof atom === 'number') {
    if (!numberIsFinite(atom) || Object.is(atom, -0)) throw new TypeError(`invalid PTC value number at ${path}`)
    return atom
  }
  if (!isRecord(atom) || typeof atom.tag !== 'string') throw new TypeError(`invalid PTC value atom at ${path}`)
  if (atom.tag === 'undefined') {
    assertFields(atom, UNDEFINED_FIELDS, 'PTC undefined atom')
    return { tag: 'undefined' }
  }
  if (atom.tag === 'number') {
    assertFields(atom, NUMBER_FIELDS, 'PTC number atom')
    if (atom.value === 'nan' || atom.value === 'infinity'
      || atom.value === '-infinity' || atom.value === '-0') {
      return { tag: 'number', value: atom.value }
    }
    throw new TypeError('invalid PTC special number')
  }
  if (atom.tag === 'bigint') {
    assertFields(atom, BIGINT_FIELDS, 'PTC BigInt atom')
    if (typeof atom.value !== 'string' || !regexpTest(/^(0|-[1-9][0-9]*|[1-9][0-9]*)$/, atom.value)) {
      throw new TypeError('invalid PTC BigInt')
    }
    const digits = atom.value[0] === '-' ? atom.value.length - 1 : atom.value.length
    if (digits > limits.maxBigIntDigits) throw new TypeError('PTC BigInt digit budget exceeded')
    budget.textBytes += stringBytes(atom.value)
    if (budget.textBytes > limits.maxStringBytes) throw new TypeError('PTC value string budget exceeded')
    return { tag: 'bigint', value: atom.value }
  }
  if (atom.tag === 'reference') {
    assertFields(atom, REFERENCE_FIELDS, 'PTC reference atom')
    if (!numberIsSafeInteger(atom.index) || atom.index < 0 || atom.index >= nodeCount) {
      throw new TypeError('dangling PTC value reference')
    }
    if (atom.index >= budget.nextReference) {
      if (atom.index !== budget.nextReference) throw new TypeError('non-canonical PTC value envelope')
      budget.nextReference += 1
    }
    return { tag: 'reference', index: atom.index }
  }
  throw new TypeError(`unknown PTC value atom tag ${jsonStringify(atom.tag)}`)
}

function canonicalArrayIndex(key) {
  if (!regexpTest(/^(0|[1-9][0-9]*)$/, key)) return undefined
  const index = toNumber(key)
  return numberIsSafeInteger(index) && index < 0xffffffff && toString(index) === key ? index : undefined
}

const MAX_ARRAY_LENGTH = 0xffffffff

/** Validate and detach the complete envelope before allocating hydrated arrays. */
function validateCanonicalWire(wire, limits) {
  assertFields(wire, ENVELOPE_FIELDS, 'PTC value envelope')
  if (wire.codec !== VALUE_CODEC || !isArray(wire.nodes)) throw new TypeError('invalid PTC value codec')
  if (wire.nodes.length > limits.maxNodes) throw new TypeError('PTC value node budget exceeded')
  const nodes = new Array(wire.nodes.length)
  let arraySlots = 0
  for (let index = 0; index < wire.nodes.length; index += 1) {
    const node = wire.nodes[index]
    if (!isRecord(node)) throw new TypeError(`invalid PTC value node ${index}`)
    if (node.type === 'array') {
      assertFields(node, ARRAY_NODE_FIELDS, `PTC array node ${index}`)
      if (!numberIsSafeInteger(node.length) || node.length < 0
        || node.length > MAX_ARRAY_LENGTH || node.length > limits.maxArrayLength) {
        throw new TypeError(`invalid PTC array length at node ${index}`)
      }
      if (!isArray(node.entries)) throw new TypeError(`invalid PTC array entries at node ${index}`)
      arraySlots += node.length
      if (arraySlots > limits.maxArrayLength) throw new TypeError('PTC value array slot budget exceeded')
      nodes[index] = { type: 'array', length: node.length, entries: node.entries }
    } else if (node.type === 'object') {
      assertFields(node, OBJECT_NODE_FIELDS, `PTC object node ${index}`)
      if ((node.prototype !== 'object' && node.prototype !== 'null') || !isArray(node.entries)) {
        throw new TypeError(`invalid PTC object node ${index}`)
      }
      nodes[index] = { type: 'object', prototype: node.prototype, entries: node.entries }
    } else {
      throw new TypeError(`unknown PTC value node type at ${index}`)
    }
  }

  const budget = { edges: 0, textBytes: 0, nextReference: 0 }
  const root = validateAtom(wire.root, nodes.length, limits, budget, '$')
  for (let nodeIndex = 0; nodeIndex < budget.nextReference; nodeIndex += 1) {
    const node = nodes[nodeIndex]
    const entries = []
    if (node.type === 'array') {
      let previous = -1
      for (let entryIndex = 0; entryIndex < node.entries.length; entryIndex += 1) {
        const entry = node.entries[entryIndex]
        if (!isArray(entry) || entry.length !== 2 || !numberIsSafeInteger(entry[0])
          || entry[0] <= previous || entry[0] < 0 || entry[0] >= node.length) {
          throw new TypeError(`invalid PTC array entry at node ${nodeIndex}`)
        }
        previous = entry[0]
        budget.edges += 1
        if (budget.edges > limits.maxEdges) throw new TypeError('PTC value edge budget exceeded')
        appendArray(entries, [entry[0], validateAtom(entry[1], nodes.length, limits, budget,
          `$nodes[${nodeIndex}][${entry[0]}]`)])
      }
      nodes[nodeIndex] = { type: 'array', length: node.length, entries }
      continue
    }
    const keys = new Set()
    let previousIndex = -1
    let ordinaryKeySeen = false
    for (let entryIndex = 0; entryIndex < node.entries.length; entryIndex += 1) {
      const entry = node.entries[entryIndex]
      if (!isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || setHas(keys, entry[0])) {
        throw new TypeError(`invalid PTC object entry at node ${nodeIndex}`)
      }
      const index = canonicalArrayIndex(entry[0])
      if (index === undefined) ordinaryKeySeen = true
      else if (ordinaryKeySeen || index <= previousIndex) {
        throw new TypeError('non-canonical PTC value envelope')
      } else previousIndex = index
      setAdd(keys, entry[0])
      budget.textBytes += stringBytes(entry[0])
      if (budget.textBytes > limits.maxStringBytes) throw new TypeError('PTC value string budget exceeded')
      budget.edges += 1
      if (budget.edges > limits.maxEdges) throw new TypeError('PTC value edge budget exceeded')
      appendArray(entries, [entry[0], validateAtom(entry[1], nodes.length, limits, budget,
        `$nodes[${nodeIndex}].${entry[0]}`)])
    }
    nodes[nodeIndex] = { type: 'object', prototype: node.prototype, entries }
  }
  if (budget.nextReference !== nodes.length) throw new TypeError('PTC value envelope contains unreachable nodes')
  const normalized = { codec: VALUE_CODEC, root, nodes }
  const serialization = jsonStringify(normalized)
  if (serialization !== jsonStringify(wire)) throw new TypeError('non-canonical PTC value envelope')
  return { wire: normalized, serialization }
}

function hydrateAtom(atom, nodes) {
  if (atom === null || typeof atom === 'boolean' || typeof atom === 'string' || typeof atom === 'number') return atom
  if (atom.tag === 'undefined') return undefined
  if (atom.tag === 'number') {
    if (atom.value === 'nan') return NaN
    if (atom.value === 'infinity') return Infinity
    if (atom.value === '-infinity') return -Infinity
    return -0
  }
  if (atom.tag === 'bigint') return toBigInt(atom.value)
  return nodes[atom.index]
}

/** Validate, hydrate, and own one canonical PTC value envelope without recursive stack growth. */
function decodeCanonicalValue(wire, options = {}, onDecoded) {
  const limits = limitsOf(options)
  const validated = validateCanonicalWire(wire, limits)
  const targets = new Array(validated.wire.nodes.length)
  for (let index = 0; index < validated.wire.nodes.length; index += 1) {
    const node = validated.wire.nodes[index]
    targets[index] = node.type === 'array' ? new Array(node.length)
      : node.prototype === 'null' ? Object.create(null) : {}
  }
  const root = hydrateAtom(validated.wire.root, targets)
  for (let nodeIndex = 0; nodeIndex < validated.wire.nodes.length; nodeIndex += 1) {
    const node = validated.wire.nodes[nodeIndex]
    const target = targets[nodeIndex]
    for (let entryIndex = 0; entryIndex < node.entries.length; entryIndex += 1) {
      const entry = node.entries[entryIndex]
      Object.defineProperty(target, entry[0], {
        value: hydrateAtom(entry[1], targets),
        enumerable: true, configurable: true, writable: true,
      })
    }
  }
  const canonical = encodeValue(root, limits)
  const serialization = jsonStringify(canonical)
  if (serialization !== validated.serialization) throw new TypeError('non-canonical PTC value envelope')
  onDecoded?.(targets)
  return { value: root, wire: canonical, serialization }
}

/** Validate and hydrate one canonical PTC value envelope without recursive stack growth. */
export function decodeValue(wire, options = {}, onDecoded) {
  return decodeCanonicalValue(wire, options, onDecoded).value
}

export function normalizeValueWire(wire, options = {}) {
  return decodeCanonicalValue(wire, options).wire
}

export function valueWiresEqual(left, right, options = {}) {
  try {
    return decodeCanonicalValue(left, options).serialization
      === decodeCanonicalValue(right, options).serialization
  } catch {
    return false
  }
}

/** True only when the outer structured-result projection preserves the complete value semantics. */
export function isPlainJsonTree(value) {
  const pending = [value]
  const seen = new WeakSet()
  while (pending.length > 0) {
    const current = popArray(pending)
    if (current === null || typeof current === 'string' || typeof current === 'boolean') continue
    if (typeof current === 'number' && numberIsFinite(current) && !Object.is(current, -0)) continue
    if (typeof current !== 'object') return false
    if (weakSetHas(seen, current)) return false
    weakSetAdd(seen, current)
    if (isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        if (!Object.hasOwn(current, index)) return false
        appendArray(pending, current[index])
      }
    } else {
      const keys = Object.keys(current)
      for (let index = 0; index < keys.length; index += 1) appendArray(pending, current[keys[index]])
    }
  }
  return true
}

function renderKey(key) {
  return regexpTest(IDENTIFIER, key) ? key : jsonStringify(key)
}

function atomText(atom) {
  if (atom === null || typeof atom === 'boolean' || typeof atom === 'number') return toString(atom)
  if (typeof atom === 'string') return jsonStringify(atom)
  if (atom.tag === 'undefined') return 'undefined'
  if (atom.tag === 'number') {
    return atom.value === 'nan' ? 'NaN'
      : atom.value === 'infinity' ? 'Infinity'
        : atom.value === '-infinity' ? '-Infinity' : '-0'
  }
  if (atom.tag === 'bigint') return `${atom.value}n`
  return undefined
}

/** Deterministic bounded TS-like presentation. It is never a decode format. */
export function renderValueWire(wire, options = {}) {
  const limits = limitsOf(options)
  return renderCanonicalValue(decodeCanonicalValue(wire, limits).wire, limits)
}

function renderCanonicalValue(normalized, limits) {
  const references = new Array(normalized.nodes.length)
  for (let index = 0; index < references.length; index += 1) references[index] = 0
  const count = (atom) => {
    if (isRecord(atom) && atom.tag === 'reference') references[atom.index] += 1
  }
  count(normalized.root)
  for (let nodeIndex = 0; nodeIndex < normalized.nodes.length; nodeIndex += 1) {
    const entries = normalized.nodes[nodeIndex].entries
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) count(entries[entryIndex][1])
  }
  const labels = new Map()
  let nextLabel = 0
  for (let index = 0; index < references.length; index += 1) {
    if (references[index] > 1) mapSet(labels, index, ++nextLabel)
  }

  const chunks = []
  let bytes = 0
  const append = (text) => {
    bytes += stringBytes(text)
    if (bytes > limits.maxStringBytes) invalid('$', `rendered PTC value exceeds ${limits.maxStringBytes} bytes`, 'budget', undefined,
      `rendered PTC value exceeds ${limits.maxStringBytes} bytes`)
    appendArray(chunks, text)
  }
  const emitted = new Set()
  const active = new Set()
  const tasks = [{ kind: 'atom', atom: normalized.root }]
  while (tasks.length > 0) {
    const task = popArray(tasks)
    if (task.kind === 'text') {
      append(task.text)
      continue
    }
    if (task.kind === 'leave') {
      setDelete(active, task.index)
      continue
    }
    const primitive = atomText(task.atom)
    if (primitive !== undefined) {
      append(primitive)
      continue
    }
    const index = task.atom.index
    const label = mapGet(labels, index)
    if (setHas(emitted, index)) {
      append(setHas(active, index) ? `[Circular *${label}]` : `[Reference *${label}]`)
      continue
    }
    setAdd(emitted, index)
    setAdd(active, index)
    if (label !== undefined) append(`<ref *${label}> `)
    const node = normalized.nodes[index]
    appendArray(tasks, { kind: 'leave', index })
    if (node.type === 'array') {
      append('[')
      appendArray(tasks, { kind: 'text', text: ']' })
      const entries = new Map()
      for (let entryIndex = 0; entryIndex < node.entries.length; entryIndex += 1) {
        const entry = node.entries[entryIndex]
        mapSet(entries, entry[0], entry[1])
      }
      if (node.length > 0 && !mapHas(entries, node.length - 1)) appendArray(tasks, { kind: 'text', text: ',' })
      for (let item = node.length - 1; item >= 0; item -= 1) {
        if (item < node.length - 1) appendArray(tasks, { kind: 'text', text: ', ' })
        const value = mapGet(entries, item)
        if (value !== undefined) appendArray(tasks, { kind: 'atom', atom: value })
      }
      continue
    }
    append('{')
    appendArray(tasks, { kind: 'text', text: '}' })
    for (let entryIndex = node.entries.length - 1; entryIndex >= 0; entryIndex -= 1) {
      const entry = node.entries[entryIndex]
      const key = entry[0]
      const value = entry[1]
      if (entryIndex < node.entries.length - 1) appendArray(tasks, { kind: 'text', text: ', ' })
      appendArray(tasks, { kind: 'atom', atom: value })
      appendArray(tasks, { kind: 'text', text: `${renderKey(key)}: ` })
    }
  }
  return join(chunks, '')
}

/**
 * Return a lossless outer value: plain JSON values stay structured; richer values become rendered
 * text. The untagged ranges overlap because a plain JSON root may itself be a string.
 */
export function projectValueWire(wire, options = {}) {
  return prepareValueWire(wire, options).projectedValue
}

/** Validate once when canonical storage and outer presentation are both required. */
export function prepareValueWire(wire, options = {}) {
  const limits = limitsOf(options)
  const canonical = decodeCanonicalValue(wire, limits)
  return {
    wire: canonical.wire,
    projectedValue: isPlainJsonTree(canonical.value)
      ? canonical.value
      : renderCanonicalValue(canonical.wire, limits),
  }
}
