import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { access, rm } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import test from 'node:test'
import { Session } from './host-session-fixture.js'
import { Config } from '../index.js'
import { createRuntimeBridgeOwner } from '../internal/runtime-bridge-owner.js'
import { createExecutionSeam } from '../internal/execution-seam-compat.js'
import { normalizeJournal, RECOVERY_BOUNDARY_KEY } from '../internal/session-journal.js'
import { createReplMemorySnapshot } from '../internal/repl-memory-projection.js'
import { SessionRuntime } from '../internal/session-runtime.js'
import { createUserBindingsSnapshot, USER_BINDINGS_META_KEY } from '../internal/user-bindings.js'
import { decodeValue, encodeValue, renderValueWire } from '../internal/value-wire.js'
import {
  JOURNAL_POLICY,
  appendRunCodeEvents,
  appendOnlySession,
  fixture,
  orderedSurfaceSession,
  ptcAgent,
} from './plugin-fixture.js'

test('failed host results retain recovery boundaries and activated binding snapshots for journal confirmation', async t => {
  const definition = { name: 'run_code', output: {} }
  const runtime = createExecutionSeam(Object.freeze({
    async run() { throw Error('unexpected upstream execution') },
  }), 'codeRuntime').provider
  const owner = createRuntimeBridgeOwner({
    seam: createExecutionSeam(runtime, 'codeRuntime'),
    ctx: { tools: { get: () => definition } },
    // The snapshot is supplied below; this bridge does not mount draft authoring.
    sessionConfig: { userBindingsEnabled: false }, presentationGeneration: 'binding-error-result',
    sessionId: agent => agent.id, toolSchemasForAgent: () => [],
  })
  t.after(() => owner.dispose())
  const selected = createUserBindingsSnapshot({ entries: [{ id: 'helper', name: 'helper',
    scope: 'namespace', purpose: '', enabled: true, source: 'export const value=42' }] })
  const session = orderedSurfaceSession('binding-error')
  const historySeqs = appendRunCodeEvents(
    session.events,
    'unproved-history',
    'let old=1',
    { meta: { dshPtcPlus: { version: 999 } } },
  )
  const exec = { name: 'run_code', callId: 'binding-error', agent: { id: 'binding-error', session } }
  const result = await owner.handleExecute(exec, async () => {
    const raw = await runtime.run({ program: 'throw Error(String(helper.value))', bindings: [] })
    assert.match(raw.error.message, /42/)
    return { isError: true, content: [], error: { message: raw.error.message } }
  }, undefined, selected)
  assert.deepEqual(result.meta[USER_BINDINGS_META_KEY], selected)
  assert.deepEqual(result.meta[RECOVERY_BOUNDARY_KEY], [
    { failedCallSeq: historySeqs.callSeq, frontierCallSeq: null },
  ])
  assert.equal(result.meta.dshPtcPlus.completion.kind, 'throw')
  owner.handleResult(exec, result)
})

test('keeps successful rewrites out of the prompt projection', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())
  const stableContexts = [
    { name: 'sandbox:policy', text: 'stable sandbox policy' },
    { name: 'approval:policy', text: 'stable approval policy' },
  ]
  const codeOnlyAssembly = {
    sections: [
      { name: 'tools:code-only', text: '`run_code` is the only tool you can call directly.' },
      { name: 'tools:sdk', text: 'declare const tools: unknown' },
    ],
    contexts: stableContexts, variables: {}, tools: [state.runCodeDefinition],
  }
  const session = orderedSurfaceSession('rewrite-feedback-session', [{ type: 'turn/start' }])
  const agent = ptcAgent(`${session.id}-agent`, session)
  const requestContext = { agent, scope: agent, signal: new AbortController().signal }
  const renderHeader = async (target, assembly, context) => {
    const adapted = await target.assemble(assembly, context)
    const plugin = target.sections.find(section => section.name === 'tools:ptc-plus-repl')
    const scope = context.scope ?? context.agent
    const sections = [
      ...adapted.sections.map(section => ({
        name: section.name,
        order: section.order,
        text: typeof section.text === 'function' ? section.text({ scope }) : section.text,
      })),
      { name: plugin.name, order: plugin.order, text: plugin.text({ scope }) },
    ]
    return JSON.stringify({ sections, tools: adapted.tools })
  }
  const headerOf = (assembly = codeOnlyAssembly, contextOverride = {}) =>
    renderHeader(state, assembly, { ...requestContext, ...contextOverride })
  const runtimeContexts = async () => {
    const assembly = await state.assemble(codeOnlyAssembly, { ...requestContext, signal: new AbortController().signal })
    return assembly.contexts
  }

  const baseline = await headerOf()
  const firstCode = "import { basename } from 'node:path'\nreturn basename('/a/b')"
  const first = await state.runDurable(session.id, firstCode, {}, { session, recordSession: 'deferred-result', callId: 'rewrite-first' })
  assert.match(first.meta.dshPtcPlusRewrites[0].description, /adapted the static import of "node:path"/)
  appendRunCodeEvents(session.events, 'rewrite-first', firstCode, first)
  assert.deepEqual(await runtimeContexts(), stableContexts)
  assert.equal(await headerOf(), baseline)

  const secondCode = "import { fileURLToPath } from 'node:url'\nreturn typeof fileURLToPath"
  const second = await state.runDurable(session.id, secondCode, {}, { session, recordSession: 'deferred-result', callId: 'rewrite-second' })
  assert.match(second.meta.dshPtcPlusRewrites[0].description, /adapted the static import of "node:url"/)
  appendRunCodeEvents(session.events, 'rewrite-second', secondCode, second)
  assert.deepEqual(await runtimeContexts(), stableContexts)
  assert.equal(await headerOf(), baseline)

  const later = await state.runDurable(session.id, 'return 1', {}, { session, recordSession: 'deferred-result', callId: 'rewrite-later' })
  appendRunCodeEvents(session.events, 'rewrite-later', 'return 1', later)
  assert.deepEqual(await runtimeContexts(), stableContexts)
  assert.equal(await headerOf(), baseline)
  session.events.push({ type: 'turn/end' })
  assert.deepEqual(await runtimeContexts(), stableContexts)
  assert.equal(await headerOf(), baseline)
})

test('fails closed when rewrite metadata is malformed', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())
  const valid = await state.runDurable('malformed-rewrite-source', 'return 1')
  const events = [
    { type: 'turn/start' },
    {
      type: 'tool/call', data: {
        callId: 'bad-rewrite', name: 'run_code',
        arguments: JSON.stringify({ code: 'return 1', description: 'bad' }),
      },
    },
    {
      type: 'tool/result', data: {
        message: { source: { callId: 'bad-rewrite' } },
        meta: { ...valid.meta, dshPtcPlusRewrites: [{ bad: true }] },
      },
    },
  ]
  const assembly = await state.assemble(
    { sections: [], contexts: [], variables: {}, tools: [state.runCodeDefinition] },
    {
      agent: ptcAgent('malformed-rewrite-agent', { id: 'malformed-rewrite-session', events }),
      scope: {},
      signal: new AbortController().signal,
    },
  )
  assert.equal(assembly.contexts.some(item => item?.name === 'tools:ptc-plus-rewrite-info'), false)
})

test('keeps rewritten completion unknown without a valid journal', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())
  const result = await state.runDurable(
    'unknown-rewrite-source', 'export const unknownValue = 1\nreturn unknownValue',
  )
  assert.ok(result.meta.dshPtcPlusRewrites?.length > 0)

  for (const [label, journal] of [['missing', undefined], ['malformed', {}]]) {
    const meta = structuredClone(result.meta)
    if (journal === undefined) delete meta.dshPtcPlus
    else meta.dshPtcPlus = journal
    const callId = `${label}-rewrite-journal`
    const events = [
      { type: 'turn/start' },
      {
        type: 'tool/call', data: {
          callId, name: 'run_code',
          arguments: JSON.stringify({ code: 'export const unknownValue = 1', description: label }),
        },
      },
      {
        type: 'tool/result', data: {
          message: { source: { callId } }, meta,
        },
      },
    ]
    const agent = ptcAgent(`${label}-rewrite-agent`, { id: `${label}-rewrite-session`, events })
    const assembly = await state.assembleStep(
      { sections: [], contexts: [], variables: {}, tools: [state.runCodeDefinition] },
      { agent, scope: agent, signal: new AbortController().signal },
    )
    const context = assembly.ptcContexts.find(item => item?.name === 'tools:ptc-plus-rewrite-info')
    assert.ok(context)
    assert.match(context.text, /source adjustments: stripped the export modifier/)
    assert.match(context.text, /completion is unknown because no valid execution journal is available/)
    assert.match(context.text, /do not assume it completed or failed/)
    assert.doesNotMatch(context.text, /completed after|failed after/)
  }
})

test('a throwing rewritten cell explains its continuation in the result alone', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())
  const session = orderedSurfaceSession('rewrite-failure-context', [{ type: 'turn/start' }])
  const agent = ptcAgent('rewrite-failure-context-agent', session)
  const code = 'export const failedValue = 1\nthrow new Error("boom")'
  const result = await state.runDurable(session.id, code, {}, { session, recordSession: 'deferred-result', callId: 'rewrite-failure' })
  assert.equal(result.isError, true)
  assert.ok(result.meta.dshPtcPlusRewrites?.length > 0)
  appendRunCodeEvents(session.events, 'rewrite-failure', code, result)

  const assembly = await state.assembleStep(
    { sections: [], contexts: [], variables: {}, tools: [state.runCodeDefinition] },
    { agent, scope: agent, signal: new AbortController().signal },
  )
  const context = assembly.ptcContexts.find(item => item?.name === 'tools:ptc-plus-rewrite-info')
  assert.equal(context, undefined)
  assert.match(JSON.stringify(result.meta.dshPtcPlus.diagnostics), /partially-applied/)
  assert.match(JSON.stringify(result.meta.dshPtcPlus.diagnostics), /retry\/idempotence/)
})

test('rebinds native tools for old functions and expires captured closures', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())

  await state.run('session-a', `
async function currentValue() { return tools.value({}) }
const staleValue = tools.value
`, { value: async () => 1 })

  assert.deepEqual(
    await state.run('session-a', 'return currentValue()', { value: async () => 2 }),
    { logs: [], value: 2 },
  )
  assert.deepEqual(
    await state.run('session-a', 'return currentValue()', { value: async () => 3 }),
    { logs: [], value: 3 },
  )

  const expired = await state.run('session-a', `
let expiredMessage
try { await staleValue({}) } catch (error) { expiredMessage = error.message }
return expiredMessage
`, { value: async () => 4 })
  assert.deepEqual(expired, { logs: [], value: 'PTC execution lease expired' })
})

test('exposes native tools without adapting arguments or canonical results', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())
  const calls = []
  const functions = {
    async read(args) {
      calls.push(['read', args])
      return { path: args.file_path, offset: args.offset ?? 1, lines: [{ number: 2, text: 'line' }], totalLines: 3 }
    },
    async echo(args) {
      calls.push(['echo', args])
      return args
    },
  }
  const observed = await state.executeRun('native-tools', `
const page = await tools.read({ file_path: 'src/raw.ts', limit: 1 })
const echoed = await tools.echo({ value: 7 })
return { page, echoed, toolsType: typeof tools, workspaceType: typeof workspace, hostType: typeof host }
`, functions, {})
  assert.deepEqual(observed.raw, {
    logs: [],
    value: {
      page: { path: 'src/raw.ts', offset: 1, lines: [{ number: 2, text: 'line' }], totalLines: 3 },
      echoed: { value: 7 },
      toolsType: 'object',
      workspaceType: 'undefined',
      hostType: 'undefined',
    },
  })
  assert.deepEqual(calls, [
    ['read', { file_path: 'src/raw.ts', limit: 1 }],
    ['echo', { value: 7 }],
  ])
  assert.deepEqual(observed.result.meta.dshPtcPlus.calls.map(call => [call.global, call.member]), [
    ['tools', 'read'],
    ['tools', 'echo'],
  ])
})

test('canonicalizes omitted native arguments only when the live schema accepts an empty object', async (t) => {
  const schemas = [
    {
      name: 'zero',
      parameters: {
        type: 'object',
        properties: { detail: { type: 'boolean' } },
        additionalProperties: false,
      },
    },
    {
      name: 'required',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    {
      name: 'unsupported',
      parameters: { type: 'object', minProperties: 1 },
    },
  ]
  const session = orderedSurfaceSession('empty-native-arguments')
  const { events } = session
  const first = fixture({}, { schemas })
  t.after(() => first.dispose())
  const calls = []
  const source = `
const implicitEmptyResult = await tools.zero()
const explicitEmptyResult = await tools.zero({})
`
  const recorded = await first.runDurable(session.id, source, {
    zero: async args => { calls.push(args); return Object.keys(args).length },
  }, { session, recordSession: 'deferred-result', callId: 'empty-native-arguments-call' })

  assert.equal(recorded.isError, false)
  assert.deepEqual(calls, [{}, {}])
  assert.deepEqual(recorded.meta.dshPtcPlus.calls.map(call => decodeValue(call.args)), [{}, {}])
  appendRunCodeEvents(events, 'empty-native-arguments-call', source, recorded)

  const rejectUndefined = async args => {
    assert.equal(args, undefined)
    throw new TypeError('tool arguments must be lossless JSON')
  }
  for (const [label, program, functions, bindings = []] of [
    ['explicit undefined', 'return tools.zero(undefined)', { zero: rejectUndefined }],
    ['required input', 'return tools.required()', { required: rejectUndefined }],
    ['unsupported schema', 'return tools.unsupported()', { unsupported: rejectUndefined }],
    ['owner namespace', 'return ownerApi.zero()', {}, [{ global: 'ownerApi', functions: { zero: rejectUndefined } }]],
  ]) {
    const result = await first.run(`empty-native-arguments-${label}`, program, functions, { bindings })
    assert.equal(result.error?.kind, 'exception')
    assert.match(result.error.message, /tool arguments must be lossless JSON/)
  }
  const untrustedMetadata = await first.run(
    'empty-native-arguments-untrusted-metadata',
    'return tools.required()',
    { required: rejectUndefined },
    { toolEmptyObjectMembers: ['required'] },
  )
  assert.match(untrustedMetadata.error.message, /tool arguments must be lossless JSON/)
  await first.dispose()

  const restored = fixture({}, { schemas })
  t.after(() => restored.dispose())
  let replayDispatches = 0
  const replay = await restored.run(session.id, 'return { implicitEmptyResult, explicitEmptyResult }', {
    zero: async () => { replayDispatches += 1; return -1 },
  }, { session })
  assert.deepEqual(replay, {
    logs: [],
    value: { implicitEmptyResult: 0, explicitEmptyResult: 0 },
  })
  assert.equal(replayDispatches, 0)
})

test('preserves the native canonical tool result without projection validation', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())

  const extended = await state.executeRun('read-result-contract', `return tools.read({ file_path: 'src/a.ts' })`, {
    read: async args => ({
      path: args.file_path,
      offset: 1,
      lines: [{ number: 1, text: 'line' }],
      totalLines: 1,
      nativePresentationHint: 'ts',
    }),
  }, {})
  assert.deepEqual(extended.raw.value, {
    path: 'src/a.ts',
    offset: 1,
    lines: [{ number: 1, text: 'line' }],
    totalLines: 1,
    nativePresentationHint: 'ts',
  })
})

test('preserves owner-provided program namespaces without domain translation', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())
  const binding = {
    global: 'ownerApi',
    functions: {
      inspect: async value => ({ received: value }),
    },
    errorClass: { name: 'DomainError', memberNameProperty: 'operation' },
  }
  const observed = await state.executeRun(
    'owner-binding',
    'const staleOwnerInspect = ownerApi.inspect; return ownerApi.inspect({ exact: true })',
    {},
    { bindings: [binding] },
  )
  assert.deepEqual(observed.raw.value, { received: { exact: true } })
  assert.deepEqual(observed.result.meta.dshPtcPlus.calls.map(call => [call.global, call.member]), [
    ['ownerApi', 'inspect'],
  ])
  const expired = await state.executeRun(
    'owner-binding',
    'try { return await staleOwnerInspect({ expired: true }) } catch (error) { return error.message }',
    {},
    { bindings: [binding] },
  )
  assert.equal(expired.raw.value, 'PTC execution lease expired')
})

test('rejects owner bindings that collide with plugin program namespaces', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())
  for (const global of ['capabilities', 'code', 'repl']) {
    await assert.rejects(
      () => state.executeRun('reserved-owner-binding', 'return 1', {}, {
        bindings: [{ global, functions: { owner: async () => 1 } }],
      }),
      new RegExp(`reserved program namespace "${global}"`),
    )
  }
})

test('cold-replays an owner-provided program binding from its recorded value', async (t) => {
  const session = orderedSurfaceSession('owner-binding-replay')
  const { events } = session
  const first = fixture()
  t.after(() => first.dispose())
  let liveCalls = 0
  const source = 'const ownerReplayValue = await ownerApi.read({ key: "answer" })'
  const recorded = await first.runDurable(session.id, source, {}, {
    callId: 'owner-binding-call',
    recordSession: 'deferred-result',
    session,
    bindings: [{
      global: 'ownerApi',
      functions: { read: async () => { liveCalls += 1; return 42 } },
    }],
  })
  assert.equal(liveCalls, 1)
  assert.equal(recorded.meta.dshPtcPlus.status, 'durable')
  appendRunCodeEvents(events, 'owner-binding-call', source, recorded)
  await first.dispose()

  const restored = fixture()
  t.after(() => restored.dispose())
  let replayDispatches = 0
  const result = await restored.run(session.id, 'return ownerReplayValue', {}, {
    session,
    bindings: [{
      global: 'ownerApi',
      functions: { read: async () => { replayDispatches += 1; return -1 } },
    }],
  })
  assert.deepEqual(result, { logs: [], value: 42 })
  assert.equal(replayDispatches, 0)
})

test('preserves rich owner binding values through journal JSON and cold replay', async (t) => {
  const session = orderedSurfaceSession('owner-rich-binding-replay')
  const { events } = session
  const first = fixture()
  t.after(() => first.dispose())
  let liveCalls = 0
  const source = `
const ownerRichShared = { marker: undefined }
const ownerRichSparse = [, ownerRichShared]
const ownerRichInput = {
  shared: ownerRichShared,
  alias: ownerRichShared,
  sparse: ownerRichSparse,
  big: 42n,
  negativeZero: -0,
}
Object.defineProperty(ownerRichInput, '__proto__', {
  enumerable: true,
  configurable: true,
  writable: true,
  value: { safe: true },
})
ownerRichInput.self = ownerRichInput
const ownerRichValue = await ownerApi.transform(ownerRichInput)
`
  const transform = async (value) => {
    liveCalls += 1
    assert.equal(value.shared, value.alias)
    assert.equal(value.self, value)
    assert.equal(0 in value.sparse, false)
    assert.equal(value.sparse[1], value.shared)
    assert.equal(value.shared.marker, undefined)
    assert.equal(value.big, 42n)
    assert.equal(Object.is(value.negativeZero, -0), true)
    assert.deepEqual(Object.getOwnPropertyDescriptor(value, '__proto__')?.value, { safe: true })
    const result = { echoed: value, alias: value.shared, missing: undefined, sparse: [, value] }
    result.self = result
    return result
  }
  const recorded = await first.runDurable(session.id, source, {}, {
    session,
    bindings: [{ global: 'ownerApi', functions: { transform } }],
  })
  assert.equal(liveCalls, 1)
  assert.equal(recorded.meta.dshPtcPlus.status, 'durable')
  assert.equal(recorded.meta.dshPtcPlus.calls[0].args.codec, 'ptc-value-graph/v1')
  assert.equal(recorded.meta.dshPtcPlus.calls[0].value.codec, 'ptc-value-graph/v1')
  appendRunCodeEvents(events, 'owner-rich-binding-call', source, JSON.parse(JSON.stringify(recorded)))
  await first.dispose()

  const restored = fixture()
  t.after(() => restored.dispose())
  let replayDispatches = 0
  const result = await restored.run(session.id, `return {
    inputAlias: ownerRichValue.echoed.shared === ownerRichValue.echoed.alias,
    inputCycle: ownerRichValue.echoed.self === ownerRichValue.echoed,
    resultAlias: ownerRichValue.echoed.shared === ownerRichValue.alias,
    resultCycle: ownerRichValue.self === ownerRichValue,
    inputHole: !(0 in ownerRichValue.echoed.sparse),
    resultHole: !(0 in ownerRichValue.sparse),
    sparseAlias: ownerRichValue.sparse[1] === ownerRichValue.echoed,
    explicitUndefined: ownerRichValue.missing === undefined,
    bigint: ownerRichValue.echoed.big === 42n,
    negativeZero: Object.is(ownerRichValue.echoed.negativeZero, -0),
    ownProto: Object.hasOwn(ownerRichValue.echoed, '__proto__')
      && ownerRichValue.echoed.__proto__.safe === true,
  }`, {}, {
    session,
    bindings: [{
      global: 'ownerApi',
      functions: { transform: async () => { replayDispatches += 1; return null } },
    }],
  })
  assert.deepEqual(result, {
    logs: [],
    value: {
      inputAlias: true,
      inputCycle: true,
      resultAlias: true,
      resultCycle: true,
      inputHole: true,
      resultHole: true,
      sparseAlias: true,
      explicitUndefined: true,
      bigint: true,
      negativeZero: true,
      ownProto: true,
    },
  })
  assert.equal(replayDispatches, 0)
})

test('injects code.run and routes it to an isolated PTC runtime', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())
  const discovery = await state.run('capability-discovery-contract', `
const tree = await capabilities.tree()
const found = await capabilities.find('code')
return { tree, found }
`)
  assert.equal(discovery.error, undefined)
  assert.equal(discovery.value.tree.some(entry => entry.namespace === 'code'), true)
  assert.equal(discovery.value.found.some(entry => entry.symbol === 'code.run'), true)
  for (const [program, message] of [
    ['return capabilities.tree(1)', /does not accept arguments/],
    ['return capabilities.find(null)', /expects a query string/],
    ['return capabilities.inspect(null)', /expects an object/],
  ]) {
    const invalid = await state.run(`capability-invalid-${program.length}`, program)
    assert.equal(invalid.error.kind, 'exception')
    assert.match(invalid.error.message, message)
  }
  const description = await state.run('code-run-description', `
const inspected = await capabilities.inspect({ symbols: ['code.run'] })
return inspected.symbols[0].description
`)
  assert.match(description.value, /top-level code\.run binding/)
  assert.match(description.value, /do not use tools\.code\.run/)
  const allDescriptions = await state.run('capability-default-inspection', `
return (await capabilities.inspect()).symbols.map(item => item.namespace + '.' + item.name)
`)
  assert.equal(allDescriptions.error, undefined)
  assert.equal(allDescriptions.value.includes('code.run'), true)
  const childCode = 'const childOnly = 1; return [childOnly, await tools.read({})]'
  const functions = { read: async () => 'visible' }

  const observed = await state.executeRun('recursive-isolation', `
const parentOnly = 41
const nestedOutcome = await code.run({
  code: ${JSON.stringify(childCode)},
  description: 'Execute isolated child code',
})

return { parentOnly, nestedOutcome }
`, functions, {})

  assert.deepEqual(observed.raw.value, {
    parentOnly: 41,
    nestedOutcome: { logs: [], result: [1, 'visible'] },
  })
  assert.deepEqual(observed.raw.logs, [])
  assert.equal(state.upstreamCalls.length, 0)
  assert.equal(Object.hasOwn(functions, 'run_code'), false)
  assert.equal(observed.result.meta.dshPtcPlus.status, 'durable')
  assert.equal(observed.result.meta.dshPtcPlus.volatileReason, undefined)
  assert.deepEqual(observed.result.meta.dshPtcPlus.calls.map(call => [call.global, call.member]), [
    ['code', 'run'],
  ])
  assert.deepEqual(await state.run('recursive-isolation', `
return { parentOnly, childOnly: typeof childOnly }
`), { logs: [], value: { parentOnly: 41, childOnly: 'undefined' } })
})

test('capabilities.search retrieves bounded native contracts and preserves leases and canonical invocation', async (t) => {
  const parameters = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  const state = fixture({}, { schemas: [{
    name: 'readFile', description: 'Read a bounded file window. 读取文件内容。', parameters,
    output: { type: 'string' },
  }] })
  t.after(() => state.dispose())
  let calls = 0
  const session = orderedSurfaceSession('search-integration')
  const first = await state.executeRun(session.id, `
const capturedSearch = capabilities.search
const searchPage = await capabilities.search({query:'read file window',budgetBytes:4096})
return searchPage
`, { readFile: async () => { calls += 1; return 'body' } }, { session })
  assert.equal(first.raw.error, undefined)
  assert.equal(calls, 0)
  const page = first.raw.value
  assert.equal(page.matches[0].symbol, 'tools.readFile')
  assert.deepEqual(page.matches[0].contract.parameters, parameters)
  assert.deepEqual(page.matches[0].contract.returns, { type: 'string' })
  assert.equal(page.matches[0].contract.replay, 'recorded-value')
  assert.equal(page.matches[0].contract.completeness, 'unknown')
  assert.equal(page.usedBytes, Buffer.byteLength(JSON.stringify(page), 'utf8'))
  assert.ok(page.usedBytes <= 4096)
  assert.equal(first.result.meta.dshPtcPlus.status, 'durable')
  assert.deepEqual(first.result.meta.dshPtcPlus.calls.map(call => [call.global, call.member]), [['capabilities', 'search']])
  const second = await state.run(session.id, `
let expired
try { await capturedSearch({query:'read'}) } catch (error) { expired=error.message }
return {expired, body:await tools.readFile({path:'native.txt'}), match:(await capabilities.search({query:'读取文件'})).matches[0].symbol}
`, { readFile: async args => { calls += 1; assert.deepEqual(args, { path: 'native.txt' }); return 'body' } }, { session })
  assert.deepEqual(second.value, { expired: 'PTC execution lease expired', body: 'body', match: 'tools.readFile' })
  assert.equal(calls, 1)
  for (const args of ['null', '{}', '{query:"read",budgetBytes:0}', '{query:"read",limit:null}']) {
    const result = await state.run(`invalid-search-${args}`, `return capabilities.search(${args})`)
    assert.equal(result.error.kind, 'exception')
    assert.match(result.error.message, /capability search/)
  }
})

test('capabilities.search cold replay retains recorded descriptions while new calls use the current owner catalog', async (t) => {
  const oldSchema = { name: 'readFile', description: 'Read the prior file contract.', parameters: { type: 'object' }, output: {} }
  const first = fixture({}, { schemas: [oldSchema] })
  t.after(() => first.dispose())
  const session = orderedSurfaceSession('search-replay')
  const recorded = await first.executeRun(session.id, `
const oldSearchPage = await capabilities.search({query:'read file',budgetBytes:4096})
return oldSearchPage.matches[0].contract.description
`, { readFile: async () => { throw new Error('discovery must not invoke the tool') } }, { session })
  assert.equal(recorded.raw.error, undefined)
  assert.equal(recorded.raw.value, oldSchema.description)
  assert.equal(recorded.result.meta.dshPtcPlus.status, 'durable')
  await first.dispose()
  const restored = fixture({}, { schemas: [{ ...oldSchema, description: 'Read the changed file contract.' }] })
  t.after(() => restored.dispose())
  const result = await restored.run(session.id, `
return {old:oldSearchPage.matches[0].contract.description, current:(await capabilities.search({query:'read file'})).matches[0].contract.description}
`, { readFile: async () => { throw new Error('restoration must not invoke the tool') } }, { session })
  assert.equal(result.error, undefined)
  assert.deepEqual(result.value, { old: oldSchema.description, current: 'Read the changed file contract.' })
})

test('preserves an existing native run_code binding', async (t) => {
  const state = fixture()
  const nativeCalls = []
  t.after(() => state.dispose())
  // A host-dispatched nested call re-enters the plugin through the same
  // top-level run_code hook DSH uses for a model-issued call.
  const dispatchNestedRun = async args => {
    const execute = state.listeners.get('tools/execute')[0]
    const exec = {
      name: 'run_code',
      callId: 'fixture-nested',
      rootCallId: 'fixture-root',
      parent: { id: 'fixture-parent-token' },
      agent: { id: 'host-recursion' },
    }
    const result = await execute(exec, async () => {
      const raw = await state.runtime.run({
        program: args.code,
        bindings: [],
        signal: new AbortController().signal,
      })
      if (raw.error !== undefined) {
        return { isError: true, content: [], error: { message: raw.error.message } }
      }
      return {
        isError: false,
        content: [],
        value: { logs: raw.logs, ...(raw.value === undefined ? {} : { result: raw.value }) },
      }
    })
    for (const listener of state.listeners.get('tools/result') ?? []) await listener(exec, result)
    return result
  }
  const hostRunCode = async args => {
    nativeCalls.push(args)
    const result = await dispatchNestedRun(args)
    if (result.isError) throw new Error(result.error.message)
    return result.value
  }

  const result = await state.run('host-recursion', `
return code.run({ code: 'return 1', description: 'Use host recursion' })
  `, { run_code: hostRunCode })
  assert.deepEqual(result.value, { logs: [], result: 1 })
  assert.deepEqual(result.logs, [])
  assert.deepEqual(nativeCalls, [{ code: 'return 1', description: 'Use host recursion' }])
  assert.equal(state.upstreamCalls.length, 0)
})

test('supports bounded recursive run_code and leaves the parent usable after overflow', async (t) => {
  const state = fixture({ maxNestedRunCodeDepth: 2 })
  t.after(() => state.dispose())
  const leaf = 'console.log("leaf"); return 0'
  const nested = `return code.run({code: ${JSON.stringify(leaf)}, description: 'Compute leaf'})`

  const bounded = await state.run('recursive-depth-ok', `
return code.run({ code: ${JSON.stringify(nested)}, description: 'Evaluate two child levels' })
  `)
  assert.deepEqual(bounded.value, { logs: [], result: { logs: ['leaf'], result: 0 } })
  assert.deepEqual(bounded.logs, [])

  const overflow = await state.run('recursive-depth-overflow', `
return code.run({ code: ${JSON.stringify(`return code.run({code: ${JSON.stringify(nested)}, description: 'Add depth'})`)}, description: 'Exceed child depth limit' })
`)
  assert.equal(overflow.error.kind, 'exception')
  assert.match(overflow.error.message, /recursion depth exceeds configured maximum 2/)
  assert.deepEqual(await state.run('recursive-depth-overflow', 'return 42'), { logs: [], value: 42 })
})

test('binds nested code.run depth to the submitted cell generation', async (t) => {
  const childCode = `return code.run({code: 'console.log("leaf"); return 0', description: 'Compute leaf'})`
  let releaseGate
  let gateStarted
  const gate = new Promise(resolve => { releaseGate = resolve })
  const started = new Promise(resolve => { gateStarted = resolve })
  const definition = { name: 'run_code', output: {} }
  const runtime = createExecutionSeam(Object.freeze({
    language: 'typescript',
    isolation: 'worker-thread',
    async run() { throw new Error('A PTC child must use its selected compiler') },
  }), 'codeRuntime').provider
  const owner = createRuntimeBridgeOwner({
    seam: createExecutionSeam(runtime, 'codeRuntime'),
    ctx: {
      tools: { get: () => definition },
    },
    sessionConfig: {
      userBindingsEnabled: false,
      computeMs: 5_000,
      maxWallMs: 20_000,
      maxNestedRunCodeDepth: 2,
    },
    maxNestedRunCodeDepth: 2,
    presentationGeneration: 'nested-config-test-generation',
    sessionId: agent => agent.id,
    toolSchemasForAgent: () => [],
  })
  t.after(() => owner.dispose())
  const agent = { id: 'nested-config-generation', session: { id: 'nested-config-generation', events: [] } }

  const execute = async (callId, program, bindings = []) => {
    const exec = { name: 'run_code', callId, agent }
    let raw
    const result = await owner.handleExecute(exec, async () => {
      raw = await runtime.run({ program, bindings })
      const meta = definition.output.presentationMeta?.({}, raw.value)
      return raw.error === undefined
        ? { isError: false, value: raw.value, content: [], meta }
        : { isError: true, content: [], error: { message: raw.error.message }, meta }
    })
    owner.handleResult(exec, result)
    return raw
  }

  const active = execute('nested-generation-active', `
await tools.wait({})
return code.run({ code: ${JSON.stringify(childCode)}, description: 'Use submitted depth limit' })
`, [{ global: 'tools', functions: { wait: async () => { gateStarted(); await gate } } }])
  await started
  owner.reconfigure({
    userBindingsEnabled: false,
    computeMs: 5_000,
    maxWallMs: 20_000,
    maxNestedRunCodeDepth: 1,
  })
  releaseGate()

  const completed = await active
  assert.equal(completed.error, undefined, JSON.stringify(completed.error))
  assert.deepEqual(completed.value, {
    logs: [],
    result: { logs: ['leaf'], result: 0 },
  })
  const next = await execute('nested-generation-next', `
return code.run({ code: ${JSON.stringify(childCode)}, description: 'Use next depth limit' })
`)
  assert.equal(next.error.kind, 'exception')
  assert.match(next.error.message, /recursion depth exceeds configured maximum 1/)
})

test('validates nested run_code arguments as a closed object', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())

  const result = await state.run('recursive-arguments', `
let message
try {
  await code.run({ code: 'return 1', description: 'Reject extra input', extra: true })
} catch (error) {
  message = error.message
}
return message
`)
  assert.match(result.value, /expects exactly code and description string properties/)
  assert.equal(state.upstreamCalls.length, 0)
})

test('turns child runtime failure into a normal binding error and keeps the parent usable', async (t) => {
  const controller = new AbortController()
  // The child loops forever, so this test states the budget it asserts: the
  // nested run has to reach its compute deadline.
  const state = fixture({ computeMs: 500, maxWallMs: 10_000 })
  t.after(() => state.dispose())

  const result = await state.run('recursive-child-failure', `
let childFailure
try {
  await code.run({ code: 'for (;;) {}', description: 'Reach child timeout' })
} catch (error) {
  childFailure = { name: error.name, operation: error.operation, message: error.message }
}
return childFailure
`, {}, { controller })
  assert.equal(result.value.name, 'CodeExecutionError')
  assert.equal(result.value.operation, 'run')
  assert.match(result.value.message, /nested run_code failed \(timeout\): compute budget exhausted/)
  assert.deepEqual(result.logs, [])
  assert.deepEqual(await state.run('recursive-child-failure', 'return 42'), { logs: [], value: 42 })
})

test('preserves the external-effect boundary when code.run is cancelled', async (t) => {
  let childStarted
  const started = new Promise(resolve => { childStarted = resolve })
  const state = fixture({ computeMs: 1_000, maxWallMs: 2_000 })
  t.after(() => state.dispose())
  const controller = new AbortController()
  const pending = state.runDurable('recursive-cancel', `
return code.run({ code: 'await tools.started({}); await new Promise(() => {})', description: 'Wait in child' })
`, { started: async () => { childStarted(); return null } }, { controller })
  await started
  controller.abort('cancel child')
  const cancelled = await pending
  assert.equal(cancelled.meta.dshPtcPlus.status, 'discarded')
  assert.equal(cancelled.meta.dshPtcPlus.volatileReason, 'code.run')

  const continued = await state.run('recursive-cancel', 'return repl.state({ action: "list" })')
  assert.equal(continued.value.mode, 'volatile')
  assert.equal(continued.value.volatileReason, 'code.run')
  assert.deepEqual(continued.logs, [])
})

test('cold-replays a settled code.run result without dispatching the child again', async (t) => {
  let calls = 0
  const functions = { read: async () => { calls++; return 42 } }
  const session = orderedSurfaceSession('recursive-replay')
  const { events } = session
  const first = fixture()
  t.after(() => first.dispose())
  const code = `const recursiveReplayResult = await code.run({
  code: 'return tools.read({})',
  description: 'Compute isolated child value',
})`
  const recorded = await first.runDurable(session.id, code, functions, { session, recordSession: 'deferred-result', callId: 'recursive-parent' })
  assert.equal(calls, 1)
  assert.equal(recorded.meta.dshPtcPlus.calls[0].member, 'run')
  appendRunCodeEvents(events, 'recursive-parent', code, recorded)
  await first.dispose()

  const restored = fixture()
  t.after(() => restored.dispose())
  const result = await restored.run(session.id, 'return recursiveReplayResult', functions, { session })
  assert.deepEqual(result, { logs: [], value: { logs: [], result: 42 } })
  assert.equal(calls, 1)
  assert.equal(restored.upstreamCalls.length, 0)
})

test('materializes binding failures as the declared tool error class', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())

  const result = await state.run('session-a', `
let caught
try { await tools.fail({}) } catch (error) {
  caught = { name: error.name, toolName: error.toolName, message: error.message }
}
return caught
`, { fail: async () => { throw new Error('denied') } })
  assert.deepEqual(result, {
    logs: [],
    value: { name: 'ToolCallError', toolName: 'fail', message: 'denied' },
  })
})

test('preserves available native tool error codes as a structured diagnostic cause', async (t) => {
  const session = orderedSurfaceSession('host-cause')
  const { events } = session
  const state = fixture()
  t.after(() => state.dispose())

  const code = 'return await tools.read({ file_path: "missing" })'
  const observed = await state.executeRun(session.id, code, {
    read: async () => {
      const error = new Error('file not found')
      error.code = 'ENOENT'
      throw error
    },
  }, { session, recordSession: 'deferred-result', callId: 'host-cause-call' })
  const diagnostic = observed.result.meta.dshPtcPlus.diagnostics[0]
  assert.equal(diagnostic.code, 'PTC-X001')
  assert.deepEqual(diagnostic.cause, { code: 'ENOENT', message: 'file not found' })
  assert.match(observed.raw.error.message, /cause: ENOENT: file not found/)
  assert.equal(Object.hasOwn(diagnostic, 'dispatchState'), false)
  appendRunCodeEvents(events, 'host-cause-call', code, observed.result)
  await state.dispose()

  const restored = fixture()
  t.after(() => restored.dispose())
  let replayedCalls = 0
  const recovered = await restored.run(session.id, 'return 42', {
    read: async () => {
      replayedCalls += 1
      throw new Error('host call was repeated')
    },
  }, { session })
  assert.deepEqual(recovered, { logs: [], value: 42 })
  assert.equal(replayedCalls, 0)
})

test('ignores throwing diagnostic accessors on native tool errors', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())

  const observed = await state.executeRun('host-throwing-error-properties', 'return await tools.fail({})', {
    fail: async () => {
      const error = new Error('original host failure')
      Object.defineProperties(error, {
        diagnostic: { get() { throw new Error('diagnostic getter escaped') } },
        cause: { get() { throw new Error('cause getter escaped') } },
      })
      throw error
    },
  }, {})
  assert.equal(observed.result.meta.dshPtcPlus.diagnostics[0].code, 'PTC-X001')
  assert.deepEqual(observed.result.meta.dshPtcPlus.diagnostics[0].cause, {
    message: 'original host failure',
  })
  assert.match(observed.raw.error.message, /cause: original host failure/)
  assert.deepEqual(await state.run('host-throwing-error-properties', 'return 42'), { logs: [], value: 42 })
})

test('distinguishes nested native missing descriptions from the outer run_code transport', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())
  const observed = await state.executeRun(
    'nested-description-diagnostic',
    'return await tools.read({ command: "pwd" })',
    {
      read: async () => {
        throw new Error('invalid arguments: missing required property "options.description"')
      },
    },
    {},
  )
  const failure = observed.result.meta.dshPtcPlus.diagnostics[0]
  assert.equal(failure.code, 'PTC-X001')
  assert.match(failure.message, /nested native tool arguments.*JSON path \$\.options\.description/)
  assert.match(failure.message, /outer run_code transport/)
  assert.ok(failure.help.some(item => /nested native-tool argument object/.test(item)))
})


test('isolated children deliver canonical graphs, distinguish undefined, and preserve binding isolation', async t => {
  const state = fixture()
  t.after(() => state.dispose())
  const leaf = `const shared = { big: 2n }; const x = { a: shared, b: shared, sparse: [, undefined], nan: NaN, neg: -0 }; x.self = x; return x`
  const nested = `const r = await code.run({code: ${JSON.stringify(leaf)}, description: 'Graph leaf'}); return r.result`
  const result = await state.run('child-graph', `
const child = await code.run({code: ${JSON.stringify(nested)}, description: 'Graph child'})
const explicit = await code.run({code: 'return undefined', description: 'Explicit undefined'})
const absent = await code.run({code: 'const hidden = 1', description: 'No completion value'})
const text = await code.run({code: 'return "2n"', description: 'Ordinary string'})
return { type: typeof child.result.a.big, next: child.result.a.big + 1n === 3n,
  cycle: child.result.self === child.result, shared: child.result.a === child.result.b,
  hole: !(0 in child.result.sparse), undefinedSlot: 1 in child.result.sparse,
  nan: Number.isNaN(child.result.nan), neg: Object.is(child.result.neg, -0),
  explicit: Object.hasOwn(explicit, 'result') && explicit.result === undefined,
  absent: !Object.hasOwn(absent, 'result'), text: text.result === '2n',
  isolated: typeof shared === 'undefined' && typeof hidden === 'undefined' }
`)
  assert.deepEqual(result, { logs: [], value: { type: 'bigint', next: true, cycle: true,
    shared: true, hole: true, undefinedSlot: true, nan: true, neg: true,
    explicit: true, absent: true, text: true, isolated: true } })
})

test('JSON-persisted child graphs replay without effects and historical display strings remain strings', async t => {
  for (const historical of [false, true]) {
    let dispatches = 0
    const functions = { count: async () => { dispatches++; return 1 } }
    const session = orderedSurfaceSession(`child-wire-replay-${historical}`)
    const first = fixture()
    t.after(() => first.dispose())
    const source = `const childSaved = await code.run({code: 'await tools.count({}); const x={big:2n}; x.self=x; return x', description: 'Persist child graph'})`
    const recorded = await first.runDurable(session.id, source, functions, { session, recordSession: 'deferred-result', callId: 'child-recorded' })
    const persisted = JSON.parse(JSON.stringify(recorded))
    if (historical) persisted.meta.dshPtcPlus.calls[0].value = encodeValue({ logs: [], result: '2n' })
    appendRunCodeEvents(session.events, 'child-recorded', source, persisted)
    await first.dispose()
    const restored = fixture()
    t.after(() => restored.dispose())
    const result = await restored.run(session.id, historical
      ? 'return {type: typeof childSaved.result, next: childSaved.result + 1n}'
      : 'return {big: childSaved.result.big + 1n === 3n, cycle: childSaved.result.self === childSaved.result}', functions, { session })
    assert.deepEqual(result, { logs: [], value: historical ? {type: 'string', next: '2n1'} : {big: true, cycle: true} })
    assert.equal(dispatches, 1)
    assert.equal(restored.upstreamCalls.length, 0)
  }
})

test('parameter and completed-result transfer failures expose different effects without retry', async t => {
  const state = fixture()
  t.after(() => state.dispose())
  let dispatches = 0
  const functions = { rich: async () => { dispatches++; return new Date(0) } }
  const parameter = await state.run('parameter-failure', 'return tools.rich({date: new Date(0)})', functions)
  assert.match(parameter.error.message, /parameter was not dispatched[^]*Date[^]*select needed data/)
  assert.equal(dispatches, 0)
  const result = await state.run('result-failure', 'return tools.rich({})', functions)
  assert.match(result.error.message, /ToolCallError[^]*call completed[^]*external effects[^]*do not repeat[^]*Date/)
  assert.equal(dispatches, 1)
  assert.deepEqual(await state.run('result-failure', 'return 42', functions), { logs: [], value: 42 })
  assert.equal(dispatches, 1)
})


test('isolated computation admits sparse graphs without spending an unused presentation budget', async t => {
  const state = fixture({maxOutputBytes: 1000})
  t.after(() => state.dispose())
  const result = await state.run('sparse-child', `
const child = await code.run({code: 'return new Array(3000)', description: 'Compute sparse array'})
return {length: child.result.length, hole: !(0 in child.result)}
`)
  assert.deepEqual(result, {logs: [], value: {length: 3000, hole: true}})
  const direct = await state.run('sparse-direct', 'return new Array(3000)')
  assert.equal(direct.error.kind, 'invalid-output')
  assert.match(direct.error.message, /rendered PTC value exceeds 1000 bytes[^]*reduce the transferred graph/)
})


test('native child delegation keeps owner-defined rich results and legacy upstream errors', async t => {
  const native = fixture()
  t.after(() => native.dispose())
  let dispatched = 0
  const value = await native.run('native-rich', `
const child = await code.run({code:'return 2n',description:'Delegate native child'})
return {owner: child.native, next: child.answer + 1n === 3n, wrapped: Object.hasOwn(child,'result')}
`, {run_code: async () => {dispatched++; return {native:true, answer:2n}}})
  assert.deepEqual(value, {logs: [], value: {owner:true, next:true, wrapped:false}})
  assert.equal(dispatched, 1)
  const legacy = fixture({legacyBindingSettings:true}, {upstreamRun: async () => ({logs:[],error:{kind:'exception',message:'legacy child error'}})})
  t.after(() => legacy.dispose())
  const failed = await legacy.run('legacy-child-error', 'return code.run({code:"return 1",description:"Legacy child"})')
  assert.equal(failed.error.kind, 'exception')
  assert.match(failed.error.message, /nested run_code failed \(exception\): legacy child error/)
})


test('host validation without a runtime cell creates no settlement or replayable source', async t => {
  const definition = {name: 'run_code', output: {}}
  const runtime = createExecutionSeam(Object.freeze({async run() {throw Error('unexpected upstream')}}), 'codeRuntime').provider
  const owner = createRuntimeBridgeOwner({seam:createExecutionSeam(runtime,'codeRuntime'),
    ctx:{tools:{get:()=>definition},get:()=>undefined}, sessionConfig:{userBindingsEnabled:false},
    presentationGeneration:'no-cell', sessionId:agent=>agent.id, toolSchemasForAgent:()=>[]})
  t.after(()=>owner.dispose())
  const exec = {name:'run_code',callId:'host-denied',agent:{id:'host-denied',session:orderedSurfaceSession('host-denied')}}
  const denied = await owner.handleExecute(exec, async()=>({isError:true,content:[],error:{message:'host validation denied'}}))
  owner.handleResult(exec,denied)
  assert.equal(denied.meta,undefined)
  assert.equal(await owner.observeRepl(exec.agent.id,createReplMemorySnapshot([])),undefined)
  assert.equal(await owner.observeRepl(exec.agent.id, createReplMemorySnapshot([{ name: 'retained', kind: 'variable',
    definition: { source: 'let retained = 1', line: 1, column: 1 } }])), undefined,
  'An absent public session service does not create or restore a runtime for observation.')
  const next = {...exec,callId:'next'}
  const result = await owner.handleExecute(next, async()=> {
    const raw = await runtime.run({program:'return 42',bindings:[]})
    return {isError:false,content:[],value:raw.value,meta:definition.output.presentationMeta({},raw.value)}
  })
  owner.handleResult(next,result)
  assert.equal(result.value,42)
  assert.equal(result.meta.dshPtcPlus.completion.kind,'return')
})


test('managed scope tools are absent from compiled cells and contracts while retained functions use the supplied view', async t => {
  const schemas = ['closedProbe', 'keptProbe'].map(name => ({ name, description: `${name} complete contract`,
    parameters: { type: 'object' }, output: { type: 'string' } }))
  const state = fixture({ capabilityManagementEnabled: true, capabilityBaseline: '[]',
    capabilityOverrides: '{"tools.closedProbe":"closed"}', capabilityStatistics: '{"enabled":false}' }, { scopedSchemas: schemas })
  t.after(() => state.dispose())
  const session = appendOnlySession('managed-compiled-tools')
  const agent = ptcAgent(session.id, session)
  const assembly = { sections: [{ name: 'tools:code-only', text: 'run_code only' },
    { name: 'tools:sdk', text: 'full native SDK' }], contexts: [], variables: {}, tools: [state.runCodeDefinition] }
  const projected = await state.assembleStep(assembly, { agent, scope: agent, signal: new AbortController().signal })
  assert.doesNotMatch(projected.sections.map(section => section.text).join('\n'), /closedProbe|full native SDK/)
  let calls = 0
  const functions = { closedProbe: async () => { calls++; return 'closed' }, keptProbe: async () => { calls++; return 'kept' } }
  const first = await state.executeRun(session.id, `
const captured = tools.keptProbe
function currentProbe() { return typeof tools.keptProbe }
const disclosure = await capabilities.search({query:'keptProbe'})
return {closed:typeof tools.closedProbe, kept:await tools.keptProbe({}), keys:Object.keys(tools), contract:disclosure.matches[0].symbol}
`, functions, { session, recordSession: true })
  assert.equal(first.raw.error, undefined)
  assert.deepEqual(first.raw.value, { closed: 'undefined', kept: 'kept', keys: ['keptProbe'], contract: 'tools.keptProbe' })
  assert.equal(calls, 1)
  assert.ok(first.result.meta.dshPtcPlusCapabilities.expanded.includes('tools.keptProbe'))
  const second = await state.executeRun(session.id, `return {live:currentProbe(), expired:await captured({}).then(()=>false,()=>true)}`, functions, { session, recordSession: true })
  assert.deepEqual(second.raw.value, {live:'function', expired:true})
})


test('managed PTC prompts retain run_code and the scoped editor across empty and populated collapse sections', async t => {
  for (const [id, text] of [['empty', ''], ['populated', 'run_code only']]) {
    const state = fixture({ capabilityManagementEnabled: true, capabilityBaseline: '[]',
      capabilityOverrides: '{"tools.closedProbe":"closed"}', capabilityStatistics: '{"enabled":false}' },
    { scopedSchemas: [{ name: 'closedProbe', description: 'Closed contract', parameters: { type: 'object' }, output: {} }] })
    t.after(() => state.dispose())
    const session = appendOnlySession(`managed-transports-${id}`)
    const agent = ptcAgent(session.id, session)
    const projected = await state.assembleStep({ sections: [{ name: 'tools:code-only', text },
      { name: 'tools:sdk', text: 'native sdk' }], contexts: [], variables: {},
    tools: [state.runCodeDefinition, { name: 'closedProbe', parameters: { type: 'object' } }] },
    { agent, scope: agent, signal: agent.signal })
    assert.ok(projected.tools.some(schema => schema.name === 'run_code'))
    assert.equal(projected.tools.some(schema => schema.name === 'closedProbe'), false)
    assert.deepEqual(projected.tools.map(schema => schema.name), ['run_code'])
    assert.equal(agent.ctx.tools.get('edit_run_code')?.name, 'edit_run_code')
    assert.equal(state.ctx.tools.get('edit_run_code'), undefined)
  }
})


test('registered capability command lists public inventory and records the choice it states', async t => {
  const { ptcAgent, appendOnlySession } = await import('./plugin-fixture.js')
  const { readCapabilityCommandReceipt } = await import('../internal/capability-command-receipt.js')
  const { capabilitySelectionOf } = await import('../internal/capability-selection.js')
  let command
  // The catalogue read names a session and asks the Host which agent holds it, so this
  // fixture's registry reports the same agent the command is invoked with. A session no
  // agent holds states the face its own record froze, and this one records none.
  const liveAgents = []
  const state = fixture({ capabilityManagementEnabled: true }, { agents: { list: () => liveAgents },
    commands: { register(definition) { command = definition; return () => {} } },
    schemas: [{ name: 'probe', description: 'Ordinary probe', parameters: {} },
      { name: 'mcp__docs__search', description: 'Search docs', parameters: {} },
      { name: 'read_mcp_resource', description: 'Read MCP resource', parameters: {} }] })
  t.after(() => state.dispose())
  state.ctx.skills = { snapshot: async () => ({ complete: true, skills: [{ name: 'research', description: 'Research skill',
    provider: 'test', source: 'test', invocation: { modelInvocable: true, userInvocable: true } }] }) }
  const hostSections = [{ name: 'mcp-resource-servers', text: 'as the server argument: ["docs"].' },
    { name: 'mcp:docs', text: 'Docs server owner instructions' }]
  // A choice is a plugin record, which only a real Session commits; the fixture states the
  // protected head the host publishes at the first accepted step.
  const session = Session.create('command-choices')
  session.append('system/message', { turn: 1, step: 1,
    message: { role: 'system', id: 'system-head', source: { kind: 'system-prompt' },
      content: [{ type: 'text', text: 'Host system prompt' }] } }, { surfaceOp: 'append' })
  const agent = ptcAgent('command-choices', session)
  liveAgents.push(agent)
  const signal = new AbortController().signal
  agent.signal = signal; agent.runMaintenance = operation => operation(signal)
  await state.assemble({ sections: hostSections, contexts: [], variables: {}, tools: [state.runCodeDefinition] }, { agent, scope: agent, signal })
  state.ctx.systemPrompt.assemble = async () => ({ sections: hostSections })
  const invoke = rawInput => command.handler({ commandId: 'test-command', rawInput, agent, signal })
  const list = async rawInput => JSON.parse((await invoke(rawInput)).text).entries
  assert.equal((await list('list tools probe')).length, 1)
  assert.ok((await list('list tools')).every(entry => entry.category === 'tool' && entry.source.kind !== 'mcp'))
  assert.deepEqual((await list('list skills')).map(entry => entry.id), ['skills.research'])
  assert.ok((await list('list mcp')).every(entry => ['resource', 'server'].includes(entry.category)))
  // A server row states the one dimension it decides: its members carry the disclosure, so
  // an entry that added one would answer for a choice the row does not have.
  const serverEntry = (await list('list mcp docs')).find(entry => entry.id === 'mcpServers.docs')
  assert.ok(serverEntry, 'the declared MCP server is listed')
  assert.deepEqual({ saved: serverEntry.saved, temporary: serverEntry.temporary },
    { saved: { availability: 'automatic' }, temporary: { availability: 'inherit' } })
  assert.deepEqual((await list('list mcp_tools')).map(entry => entry.id), ['tools.mcp__docs__search'])
  assert.ok((await list('list')).length > (await list('list tools')).length)
  assert.equal((await list('list all no-matching-entry')).length, 0)
  const changed = await invoke('set session tools.probe availability closed')
  assert.equal(changed.kind, 'success')
  // A session choice is the record the command appends: the plan is composed by the
  // next accepted step, so the receipt states what the log now holds and not a plan
  // delivery this command never made.
  assert.equal(readCapabilityCommandReceipt(changed.text).state, 'recorded')
  // The receipt names the record this command wrote: which entry, which choice and
  // which owner recorded it. What a cell later reached is not its question.
  assert.deepEqual(readCapabilityCommandReceipt(changed.text).record,
    { scope: 'session', id: 'tools.probe', dimension: 'availability', selection: 'closed' })
  assert.deepEqual(capabilitySelectionOf(session.snapshotEvents()).selection.choices,
    { 'tools.probe': { availability: 'closed' } })
  // The listing states the dimensions this row decides, each from its own source: the
  // availability this session recorded and the disclosure it never did, which stays
  // `inherit` rather than becoming a second claim about the same record. The saved
  // column states what the configuration wrote: this configuration saved no policy, so a
  // dimension only its synthesized bottom layer would answer reads `automatic`.
  assert.deepEqual((await list('list tools probe')).map(entry => ({ saved: entry.saved, temporary: entry.temporary })),
    [{ saved: { availability: 'automatic', disclosure: 'automatic' },
      temporary: { availability: 'closed', disclosure: 'inherit' } }])
  assert.deepEqual(JSON.parse((await invoke('')).text).sessionOverrides, { 'tools.probe': 'closed' })
  // The record vocabulary is asked before anything is appended, so an id it cannot name
  // fails as that diagnostic instead of reaching the message writer, and the session's
  // recorded choices are untouched by the refused command.
  for (const rawInput of ['set session probe closed', 'set session tools. closed']) {
    await assert.rejects(() => invoke(rawInput),
      /a capability choice names an entry as tools\.<name>, skills\.<name>, mcp\.<server> or mcpServers\.<server>/u)
  }
  assert.deepEqual(capabilitySelectionOf(session.snapshotEvents()).selection.choices,
    { 'tools.probe': { availability: 'closed' } })
  // A refresh composes a plan and, once this session has a protected head to publish
  // behind, delivers it as the record it is; a session still before its first accepted
  // step carries the composition as a proposal instead.
  const refreshed = await invoke('refresh')
  assert.equal(readCapabilityCommandReceipt(refreshed.text).state, 'recorded')
  // Withdrawing the declaration removes the row; the record it was about stays as it
  // was written, because a choice states a decision and never claims supply.
  state.ctx.tools.schemas = () => []
  assert.deepEqual(await list('list tools'), [])
  assert.deepEqual(capabilitySelectionOf(session.snapshotEvents()).selection.choices,
    { 'tools.probe': { availability: 'closed' } })
})

test('a refresh before the first accepted step carries its composition in the receipt', async t => {
  const { ptcAgent, appendOnlySession } = await import('./plugin-fixture.js')
  const { readCapabilityCommandReceipt } = await import('../internal/capability-command-receipt.js')
  const { CAPABILITY_PLAN_FORM } = await import('../internal/message-sources.js')
  let command
  const liveAgents = []
  const state = fixture({ capabilityManagementEnabled: true }, { agents: { list: () => liveAgents },
    commands: { register(definition) { command = definition; return () => {} } },
    schemas: [{ name: 'probe', description: 'Ordinary probe', parameters: {} }] })
  t.after(() => state.dispose())
  state.ctx.skills = { snapshot: async () => ({ complete: true, skills: [] }) }
  const hostSections = [{ name: 'mcp-resource-servers', text: 'as the server argument: ["docs"].' }]
  // No system head yet: the Host has accepted no step, so the composition this command makes is a
  // proposal that exists nowhere but its receipt — a restart reads the plan back from there.
  const session = appendOnlySession('refresh-before-head')
  const agent = ptcAgent('refresh-before-head', session)
  liveAgents.push(agent)
  const signal = new AbortController().signal
  agent.signal = signal; agent.runMaintenance = operation => operation(signal)
  await state.assemble({ sections: hostSections, contexts: [], variables: {}, tools: [state.runCodeDefinition] },
    { agent, scope: agent, signal })
  state.ctx.systemPrompt.assemble = async () => ({ sections: hostSections })
  const refreshed = await command.handler({ commandId: 'refresh-before-head', rawInput: 'refresh', agent, signal })
  const receipt = readCapabilityCommandReceipt(refreshed.text)
  assert.equal(receipt.state, 'pending')
  assert.equal(receipt.proposal.commandId, 'refresh-before-head')
  assert.equal(receipt.proposal.rawInput, 'refresh')
  assert.equal(receipt.proposal.message.source.form, CAPABILITY_PLAN_FORM)
})

test('the explorer states the shared operations the cell program has, not the ones the composition froze', async t => {
  // The bridge is the one place a program's `tools` members and the explorable rows are made
  // of one set, and a derived row states an invocation path. Only the program the cell runs
  // can say which calls it has: the composition is built from the definitions the Host
  // resolves for the scope, and a cell handed less may not be told to call what it lacks.
  // This asserts that the third argument reaches `capabilities.*` — the reader of that set —
  // rather than that some layer filters it a second time.
  const schemas = ['run_code', 'skill', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']
    .map(name => ({ name, description: `${name} complete contract`, parameters: { type: 'object' }, output: { type: 'string' } }))
  const state = fixture({ capabilityManagementEnabled: true, capabilityBaseline: '[]',
    capabilityStatistics: '{"enabled":false}' }, { schemas })
  t.after(() => state.dispose())
  state.ctx.skills = { snapshot: async () => ({ complete: true, skills: [
    { name: 'algebra', description: 'Algebra instructions', provider: 'test', source: 'test',
      invocation: { modelInvocable: true, userInvocable: true } },
  ] }) }
  const session = appendOnlySession('explored-delivered-operations')
  const agent = ptcAgent(session.id, session)
  const signal = new AbortController().signal
  await state.assembleStep({ sections: [
    { name: 'tools:sdk', text: 'full native SDK' },
    { name: 'mcp-resource-servers', text: 'Use the following MCP resource servers as the server argument: ["docs"].' },
    { name: 'mcp:docs', text: 'Docs guidance.' },
  ], contexts: [], variables: {}, tools: [state.runCodeDefinition] }, { agent, scope: agent, signal })
  const observed = await state.executeRun(session.id, `
const tree = await capabilities.tree()
const inspected = await capabilities.inspect({ symbols: ['skills.algebra', 'mcp.docs'] })
return { tree: tree.map(entry => [entry.namespace, entry.members]), contracts: inspected.symbols.map(item => item.contract) }
`, { list_mcp_resources: async () => ({}), list_mcp_resource_templates: async () => ({}) }, { session, recordSession: true })
  assert.equal(observed.raw.error, undefined)
  const [skillContract, resourceContract] = observed.raw.value.contracts
  assert.match(skillContract, /User-only Skill: the user can invoke \/algebra/u,
    'the Skill row states the path this program still has')
  assert.doesNotMatch(skillContract, /await tools\.skill\(/u, 'the row names no loader this program lacks')
  assert.equal(resourceContract, 'MCP resource server "docs". Available operations: '
    + 'tools.list_mcp_resources({server}), tools.list_mcp_resource_templates({server}).',
  'the resource row names the operations this program was handed')
})
