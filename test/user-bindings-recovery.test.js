import { attachPtcExecutor } from './tool-executor-fixture.js'
import { hostProgramToolSchemas, projectHostToolSchema } from '../internal/host-tool-sdk.js'
import { createFixtureExecutionProvider } from './host-fixture.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { renderPrompt, SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { readRuntimeMessage } from '../internal/runtime-messages.js'
import { JOURNAL_KEY } from '../internal/session-journal.js'
import { JOURNAL_VERSION, POST_EDIT_KEY } from '../internal/session-journal-schema.js'
import { USER_BINDING_DRAFT_META_KEY } from '../internal/user-binding-draft-projection.js'
import { createUserBindingsSnapshot, storedUserBindingsDocument, USER_BINDINGS_META_KEY } from '../internal/user-bindings.js'
import { appendOnlySession, appendRunCodeEvents, fixture, orderedSurfaceSession, ptcAgent, runNestedEditCell } from './plugin-fixture.js'

const codeOnlyAssembly = state => ({
  sections: [
    { name: 'tools:code-only', text: 'upstream code-only guidance' },
    { name: 'tools:sdk', text: 'declare const tools: unknown' },
  ],
  contexts: [],
  variables: {},
  tools: [state.runCodeDefinition],
})

/** Run one inspection against a Host whose tools are registered and whose transport is PTC. */
async function withModelSchemaHost(run) {
  const ctx = new Context()
  new SystemPrompt(ctx, SystemPrompt.Config({ includeHarnessIdentity: false, includeRuntimeContext: false }))
  // A PTC-mode executor describes its transport from the runtime it dispatches into.
  ctx.effect(() => ctx.provide('ptcRuntime', createFixtureExecutionProvider({
    language: 'typescript', isolation: 'worker-thread',
    resolve: request => ({ ...request, cwd: process.cwd(), timeoutMs: null }),
    run: async () => ({ logs: [], value: null }),
  })))
  new ToolRuntime(ctx); attachPtcExecutor(ctx)
  const agent = { id: 'model-schema-snapshot' }
  const scope = createScope(ctx, agent)
  try {
    return await run(ctx, agent, scope)
  } finally {
    await scope.dispose()
    await ctx.fiber.dispose()
  }
}

async function publicModelToolSchemas(assembly) {
  return withModelSchemaHost(async (ctx, agent, scope) => {
    for (const definition of assembly.tools) {
      // The reserved transport belongs to the executor this Host dispatches through, so it
      // reaches the model as that executor's projection rather than as a registration.
      if (definition.name !== 'run_code') scope.ctx.effect(() => scope.ctx.tools.register(definition))
    }
    const transport = ctx.tools.getAll(agent).map(projectHostToolSchema)
    return [...hostProgramToolSchemas(ctx.tools, agent), ...transport]
  })
}

function document(value) {
  return {
    entries: [{
      id: 'defaults',
      name: 'defaults',
      scope: 'namespace',
      purpose: 'Read the configured default value.',
      enabled: true,
      source: `export const value = ${value}; export function label() { return "private-${value}" }`,
    }],
  }
}

async function writeBindings(home, value) {
  return writeBindingsDocument(home, document(value))
}

async function writeBindingsDocument(home, value) {
  const directory = join(home, 'ptc-plus')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'bindings.json'), `${JSON.stringify(value, null, 2)}\n`)
}

async function rememberRequest(state, session, agent, signal = new AbortController().signal) {
  return state.assembleStep(codeOnlyAssembly(state), {
    agent,
    scope: agent,
    signal,
  })
}

function configuredBindingPrompt(assembly) {
  return assembly.ptcContexts.find(item => item.name === 'tools:ptc-plus-user-binding-defaults')?.text ?? ''
}

// A configured module records its own evaluation through the worker realm, so the
// observation stays valid before any cell supplies host program bindings.
async function evaluationCount(log) {
  try {
    return (await readFile(log, 'utf8')).split('\n').filter(line => line.length > 0).length
  } catch (error) {
    if (error.code === 'ENOENT') return 0
    throw error
  }
}

function evaluationWitness(log) {
  return {
    id: 'witness',
    name: 'evaluationWitness',
    scope: 'namespace',
    purpose: '',
    enabled: true,
    modelContext: { includeDeclaration: false, instructions: '' },
    source: `import { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(log)}, "evaluated\\n")\nexport const value = 7`,
  }
}

test('public scoped model schemas retain fields and detach parameters from definitions', async () => {
  // The registry's inspection surface serves registered capabilities; the reserved transport
  // is projected by the executor above, so its parameters stay the executor's live object.
  const parameters = { type: 'object', additionalProperties: false,
    properties: { value: { type: 'string', description: 'Initial value' } }, required: ['value'] }
  const definition = { name: 'schemas_probe', description: 'Initial schema', parameters, deferLoading: true,
    execute: () => 'unused', projectContent: () => [],
    output: { schema: { type: 'string' }, render: () => [] } }
  const registered = () => withModelSchemaHost(async (ctx, agent, scope) => {
    scope.ctx.effect(() => scope.ctx.tools.register(definition))
    return hostProgramToolSchemas(ctx.tools, agent)
  })
  const first = await registered()
  const recorded = first.find(tool => tool.name === 'schemas_probe')
  assert.deepEqual(recorded, { name: 'schemas_probe', description: 'Initial schema',
    parameters: structuredClone(parameters), deferLoading: true })
  assert.deepEqual(first.map(tool => tool.name), ['schemas_probe'])
  const bytes = JSON.stringify(recorded)
  parameters.properties.value.description = 'Changed value'
  definition.description = 'Changed schema'
  assert.equal(JSON.stringify(recorded), bytes)
  const next = (await registered()).find(tool => tool.name === 'schemas_probe')
  assert.equal(next.description, 'Changed schema')
  assert.equal(next.parameters.properties.value.description, 'Changed value')
  assert.notEqual(JSON.stringify(next), bytes)
})

test('advertises configured APIs before activation, keeps the prefix stable and cold-replays recorded bindings', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  await writeBindings(home, 1)

  const events = []
  const session = orderedSurfaceSession('user-binding-recovery', events)
  const agent = ptcAgent('user-binding-recovery-agent', session)
  const first = fixture({ userBindingsEnabled: true })
  t.after(() => first.dispose())
  const assembly = await rememberRequest(first, session, agent)
  const prefix = JSON.stringify({ system: renderPrompt(assembly),
    tools: await publicModelToolSchemas(assembly) })
  const sdk = assembly.sections.find(section => section.name === 'tools:sdk').text
  assert.doesNotMatch(sdk, /User-global REPL bindings|declare const defaults|private-1/)
  assert.equal(assembly.contexts.some(item => item.name === 'tools:ptc-plus-user-bindings'), false)
  const defaults = configuredBindingPrompt(assembly)
  assert.match(defaults, /declare const defaults/)
  // The configured API reference is delivered as the binding catalog, not as recovery
  // status, a notice, or a diagnostic, and it carries no entry source or error text.
  const catalog = assembly.messages.map(message => readRuntimeMessage(message))
    .find(record => record?.form === 'catalog')
  assert.deepEqual(catalog?.sections.map(section => section.name), ['tools:ptc-plus-user-binding-defaults'])
  assert.equal(assembly.messages.some(message => readRuntimeMessage(message)?.form === 'snapshot'), false)
  assert.doesNotMatch(defaults, /PTC Plus recovery status|Global binding API reference for run_code|error\[PTC-|^help: |^phase: |^state: /m)
  assert.doesNotMatch(defaults, /private-1/)

  const firstCode = 'const recordedDefault = defaults.value'
  const firstResult = await first.runDurable(session.id, firstCode, {}, { session, recordSession: 'deferred-result', callId: 'binding-one' })
  appendRunCodeEvents(events, 'binding-one', firstCode, firstResult)
  const activatedAssembly = await rememberRequest(first, session, agent)
  assert.deepEqual(activatedAssembly.sections, assembly.sections)
  assert.equal(renderPrompt(activatedAssembly), renderPrompt(assembly))
  assert.equal(JSON.stringify({ system: renderPrompt(activatedAssembly),
    tools: await publicModelToolSchemas(activatedAssembly) }), prefix)
  assert.deepEqual(activatedAssembly.ptcContexts, assembly.ptcContexts)
  assert.equal(firstResult.meta[USER_BINDINGS_META_KEY].entries[0].source, document(1).entries[0].source)
  await first.dispose()

  await writeBindings(home, 2)
  const restored = fixture({ userBindingsEnabled: true })
  t.after(() => restored.dispose())
  await rememberRequest(restored, session, agent)
  const result = await restored.runDurable(
    session.id,
    'return [recordedDefault, defaults.value]',
    {},
    { session },
  )
  assert.equal(result.error, undefined, JSON.stringify(result))
  assert.deepEqual(result.value, [1, 2])
})

test('preserves versioned parameter-property and enum state through live execution and cold replay', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-typescript-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const bindings = document(1)
  bindings.entries[0].source = 'export class Counter { constructor(public value: number) {} next() { return ++this.value } }; enum E { A, B, C, D = ((C) => C)(10) }; export const out = E.D'
  await writeBindingsDocument(home, bindings)
  const events = []
  const session = orderedSurfaceSession('typescript-binding-recovery', events)
  const agent = ptcAgent('typescript-binding-agent', session)
  const first = fixture({ userBindingsEnabled: true, computeMs: 5000, maxWallMs: 20_000 })
  t.after(() => first.dispose())
  await rememberRequest(first, session, agent)
  const code = 'const counter = new defaults.Counter(40); const saved = defaults.out; return counter.next()'
  const initial = await first.runDurable(session.id, code, {}, { session, recordSession: 'deferred-result', callId: 'typescript-binding' })
  assert.equal(initial.value, 41)
  assert.equal(initial.meta[JOURNAL_KEY].status, 'durable')
  appendRunCodeEvents(events, 'typescript-binding', code, initial)
  await first.dispose()
  const restored = fixture({ userBindingsEnabled: true, computeMs: 5000, maxWallMs: 20_000 })
  t.after(() => restored.dispose())
  await rememberRequest(restored, session, agent)
  const continued = await restored.runDurable(session.id, 'return [counter.next(), saved]', {}, { session })
  assert.equal(continued.error, undefined, JSON.stringify(continued))
  assert.deepEqual(continued.value, [42, 10])
  assert.deepEqual(continued.meta[JOURNAL_KEY].diagnostics, [])
})

test('contracts captured native transforms once without replaying effects or changing historical values', async t => {
  const captured = JSON.parse(await readFile(new URL('./fixtures/user-binding-native-transform.json', import.meta.url), 'utf8'))
  assert.deepEqual(captured.observed, [41, 2, 3])
  assert.deepEqual(captured.records[1].journal.calls, [])
  assert.equal(captured.records[1].journal.completion.value.root.tag, 'undefined')
  for (const keepPrefix of [true, false]) await t.test(`verified prefix: ${keepPrefix}`, async t => {
    const home = await mkdtemp(join(tmpdir(), 'ptc-transform-recovery-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    t.after(() => {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    })
    await writeBindingsDocument(home, storedUserBindingsDocument(captured.records[1].userBindings))
    const session = orderedSurfaceSession(`transform-recovery-${keepPrefix}`)
    const agent = ptcAgent(session.id, session)
    const recordedCells = []
    for (const [index, record] of captured.records.slice(keepPrefix ? 0 : 1).entries()) {
      recordedCells.push(appendRunCodeEvents(session.events, `native-${index}`, record.code, { meta: {
        [JOURNAL_KEY]: record.journal, [USER_BINDINGS_META_KEY]: record.userBindings,
      } }))
    }
    const historicalEvents = structuredClone(session.events)
    let dispatches = 0
    for (let generation = 0; generation < 2; generation++) {
      const state = fixture({ userBindingsEnabled: true })
      t.after(() => state.dispose())
      await rememberRequest(state, session, agent)
      const code = `return [${keepPrefix ? 'anchor' : 'typeof anchor'}, typeof saved, typeof after, enums.out]`
      const current = await state.runDurable(session.id, code, {
        observe: async () => { dispatches++; return 'unexpected' },
      }, { session, recordSession: 'deferred-result', callId: `continued-${generation}` })
      assert.equal(current.error, undefined)
      assert.deepEqual(current.value, [keepPrefix ? 41 : 'undefined', 'undefined', 'undefined', 10])
      assert.equal(current.meta[JOURNAL_KEY].status, 'durable')
      assert.equal(current.meta[JOURNAL_KEY].diagnostics.filter(item => item.code === 'PTC-R002').length, generation === 0 ? 1 : 0)
      if (generation === 0) {
        assert.equal(current.meta.dshPtcPlusRecoveryBoundaries.length, 1)
        assert.equal(current.meta.dshPtcPlusRecoveryBoundaries[0].frontierCallSeq,
          keepPrefix ? recordedCells[0].callSeq : null)
      } else {
        assert.equal(current.meta.dshPtcPlusRecoveryBoundaries, undefined)
      }
      assert.equal(dispatches, 0)
      appendRunCodeEvents(session.events, `continued-${generation}`, code, current)
      await state.dispose()
    }
    assert.deepEqual(session.events.slice(0, historicalEvents.length), historicalEvents)
  })
})

test('does not cold-replay a failed binding initializer that issued a host call', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-failed-binding-call-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const broken = {
    id: 'broken-call',
    name: 'brokenCall',
    scope: 'namespace',
    purpose: '',
    enabled: true,
    source: `
await tools.observe({ value: 1 })
throw new Error('initialization failed')
export const value = 1
`,
  }
  const healthy = {
    id: 'healthy-call-peer',
    name: 'healthyCallPeer',
    scope: 'namespace',
    purpose: '',
    enabled: true,
    source: 'export const value = 2',
  }
  await writeBindingsDocument(home, { entries: [broken, healthy] })

  const events = []
  const session = orderedSurfaceSession('failed-binding-call-recovery', events)
  const agent = ptcAgent('failed-binding-call-agent', session)
  const first = fixture({ userBindingsEnabled: true })
  let dispatches = 0
  await rememberRequest(first, session, agent)
  const source = 'const liveOnly = healthyCallPeer.value + 1; return liveOnly'
  const result = await first.runDurable(session.id, source, {
    observe: async () => { dispatches += 1; return 'observed' },
  }, { session, recordSession: 'deferred-result', callId: 'failed-binding-call' })
  assert.equal(result.value, 3)
  assert.equal(result.meta[JOURNAL_KEY].status, 'volatile')
  appendRunCodeEvents(events, 'failed-binding-call', source, result)
  await first.dispose()

  await writeBindingsDocument(home, { entries: [healthy] })
  const restored = fixture({ userBindingsEnabled: true })
  t.after(() => restored.dispose())
  await rememberRequest(restored, session, ptcAgent('restored-failed-binding-call-agent', session))
  const continued = await restored.runDurable(
    session.id,
    'return [typeof liveOnly, healthyCallPeer.value]',
    { observe: async () => { dispatches += 1; return 'unexpected' } },
    { session },
  )
  // The volatile cell recorded the value it created, so recovery installs it
  // instead of re-running the cell: the binding is present and the host call in
  // the initializer never happens again.
  assert.deepEqual(continued.value, ['number', 2])
  assert.equal(dispatches, 1)
})

test('new sessions discover opted-in API documentation without evaluating modules during assembly', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-prompt-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const entry = {
    id: 'files', name: 'fileTools', scope: 'namespace', purpose: 'Read text files.', enabled: true,
    source: 'await tools.observe({}); export async function readText(path: string): Promise<string> { return path }',
    modelContext: { includeDeclaration: true, instructions: 'Use fileTools.readText(path) for text.' },
  }
  const hidden = { ...entry, id: 'hidden', name: 'quietTools', source: 'export const value = 2',
    modelContext: { includeDeclaration: false, instructions: '' } }
  const broken = { ...entry, id: 'broken', name: 'brokenTools', source: 'throw new Error("initializer failed"); export const value = 3',
    modelContext: { includeDeclaration: true, instructions: '' } }
  const evaluationLog = join(home, 'binding-evaluations.log')
  const witness = evaluationWitness(evaluationLog)
  await writeBindingsDocument(home, { entries: [entry, hidden, broken, witness, { ...entry, id: 'disabled', name: 'disabledTools',
    enabled: false, modelContext: {} }] })
  const state = fixture({ userBindingsEnabled: true, computeMs: 5000, maxWallMs: 20_000 })
  t.after(() => state.dispose())
  const session = orderedSurfaceSession('new-session-docs')
  const agent = ptcAgent(session.id, session)
  let initializations = 0
  const assembly = await rememberRequest(state, session, agent)
  const prompt = configuredBindingPrompt(assembly)
  assert.match(prompt, /Use fileTools.readText\(path\)/)
  assert.match(prompt, /readText\(path: string\): Promise<string>/)
  assert.match(prompt, /brokenTools/)
  assert.doesNotMatch(prompt, /quietTools|evaluationWitness|disabledTools|tools\.observe|initializer failed/)
  assert.doesNotMatch(prompt, /PTC Plus recovery status|Global binding API reference for run_code|error\[PTC-|^help: |^phase: |^state: /m)
  // The witness is configured before assembly, so a module evaluation triggered by
  // prompt assembly itself would already be observable here.
  assert.equal(await evaluationCount(evaluationLog), 0)
  const code = 'return [await fileTools.readText("example.txt"), quietTools.value, evaluationWitness.value]'
  const result = await state.runDurable(session.id, code, { observe: async () => { initializations++; return null } }, { session, recordSession: 'deferred-result', callId: 'first-use' })
  assert.deepEqual(result.value, ['example.txt', 2, 7])
  assert.equal(initializations, 1)
  assert.equal(await evaluationCount(evaluationLog), 1)
  appendRunCodeEvents(session.events, 'first-use', code, result)
  const after = await rememberRequest(state, session, agent)
  assert.deepEqual(after.sections, assembly.sections)
  assert.equal(renderPrompt(after), renderPrompt(assembly))
  assert.deepEqual(after.ptcContexts, assembly.ptcContexts)
  assert.equal(initializations, 1)
  assert.equal(await evaluationCount(evaluationLog), 1)
  assert.deepEqual(result.meta[USER_BINDINGS_META_KEY].entries.map(entry => entry.id), ['files', 'hidden', 'witness'])
  await state.dispose()

  await writeBindingsDocument(home, { entries: [{ ...entry, modelContext: { includeDeclaration: false, instructions: '' } }] })
  const next = fixture({ userBindingsEnabled: true })
  t.after(() => next.dispose())
  const nextSession = orderedSurfaceSession('no-injection')
  const nextAgent = ptcAgent(nextSession.id, nextSession)
  const withoutInjection = await rememberRequest(next, nextSession, nextAgent)
  assert.equal(withoutInjection.sections.some(item => item.name === 'tools:ptc-plus-user-binding-defaults'), false)
  assert.equal(configuredBindingPrompt(withoutInjection), '')
  assert.doesNotMatch(JSON.stringify(withoutInjection.sections), /fileTools/)
})

test('binding prompts and declarations remain literal in appended context without changing host templates', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-literal-prompt-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const instructions = 'Render {{name}} literally; keep {{known}}, {{not valid}}, {{{nested}}}, and {{ptc_plus_user_binding_defaults}}.'
  const purpose = 'Accept {{path}} and {{known}} literally.'
  await writeBindingsDocument(home, { entries: [{
    ...document(1).entries[0], purpose, modelContext: { instructions },
    source: 'export function render(value: "{{input}}" | "{{known}}") { return value }',
  }] })
  const state = fixture({ userBindingsEnabled: true })
  t.after(() => state.dispose())
  const session = orderedSurfaceSession('literal-binding-prompt')
  const input = codeOnlyAssembly(state)
  input.sections.push({ name: 'host-template', text: 'Host {{known}}.' })
  input.variables.known = 'expanded'
  const assembly = await state.assembleStep(input, { agent: ptcAgent(session.id, session) })
  const rendered = renderPrompt(assembly)
  const configured = configuredBindingPrompt(assembly)
  assert.ok(configured.includes(instructions))
  assert.ok(configured.includes(purpose))
  assert.ok(configured.includes('value: "{{input}}" | "{{known}}"'))
  assert.equal(rendered.includes(instructions), false)
  assert.ok(rendered.includes('Host expanded.'))
  assert.equal(input.variables.known, 'expanded')
  assert.deepEqual(Object.keys(input.variables), ['known'])
})

test('model-context updates preserve live module state and recorded-value cold recovery', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-binding-context-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const entry = {
    id: 'counter', name: 'counter', enabled: true, scope: 'namespace',
    source: 'await tools.observe({}); let count = 0; export function next() { return ++count }',
  }
  const session = orderedSurfaceSession('binding-context-recovery')
  const agent = ptcAgent(session.id, session)
  let initializations = 0
  const functions = { observe: async () => { initializations++; return 'initialized' } }
  let rpc
  const first = fixture({ userBindingsEnabled: true }, { bindingRpc: handler => { rpc = handler } })
  t.after(() => first.dispose())
  await writeBindingsDocument(home, { entries: [entry] })
  const code = 'return counter.next()'
  const fingerprints = new Set()
  let prefix
  for (const [index, modelContext] of [undefined, undefined,
    { includeDeclaration: true, instructions: 'Use counter.next() for the next count.' },
    { includeDeclaration: false, instructions: 'Keep the current count.' }].entries()) {
    const catalog = await rpc('list', {}, new AbortController().signal)
    assert.equal(catalog.ok, true)
    const saved = await rpc('save', {
      intent: 'update', originalId: entry.id,
      entry: { ...entry, ...(modelContext === undefined ? {} : { modelContext }) },
      expectedRevision: catalog.value.revision,
    }, new AbortController().signal)
    assert.equal(saved.ok, true)
    const assembly = await rememberRequest(first, session, agent)
    const currentPrefix = JSON.stringify({ system: renderPrompt(assembly), tools: assembly.tools })
    prefix ??= currentPrefix
    assert.equal(currentPrefix, prefix)
    if (modelContext !== undefined) assert.ok(configuredBindingPrompt(assembly).includes(modelContext.instructions))
    const result = await first.runDurable(session.id, code, functions, { session, recordSession: 'deferred-result', callId: `counter-${index}` })
    assert.equal(result.value, index + 1)
    assert.equal(initializations, 1)
    assert.equal(result.meta[JOURNAL_KEY].status, 'durable')
    assert.equal(result.meta[JOURNAL_KEY].calls.length, index === 0 ? 1 : 0)
    assert.deepEqual(result.meta[USER_BINDINGS_META_KEY].entries[0].modelContext, modelContext)
    fingerprints.add(result.meta[USER_BINDINGS_META_KEY].entries[0].fingerprint)
    appendRunCodeEvents(session.events, `counter-${index}`, code, result)
  }
  assert.equal(fingerprints.size, 3)
  await first.dispose()
  const restored = fixture({ userBindingsEnabled: true })
  t.after(() => restored.dispose())
  await rememberRequest(restored, session, agent)
  const result = await restored.runDurable(session.id, code, functions, { session })
  assert.equal(result.value, 5)
  assert.equal(initializations, 1)
  assert.equal(result.meta[JOURNAL_KEY].status, 'durable')
})

test('keeps per-name overrides through configured entry removal, replacement and cold recovery', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-name-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const entry = {
    id: 'pair', name: 'pair', scope: 'top-level', enabled: true,
    source: 'await tools.observe({}); export const alpha = 1; export let beta = 2',
  }
  await writeBindingsDocument(home, { entries: [entry] })
  const session = orderedSurfaceSession('configured-name-recovery')
  const agent = ptcAgent(session.id, session)
  let initializations = 0
  const functions = { observe: async () => { initializations++; return 'initialized' } }
  let rpc
  const first = fixture({ userBindingsEnabled: true }, { bindingRpc: handler => { rpc = handler } })
  t.after(() => first.dispose())
  await rememberRequest(first, session, agent)
  const code = 'alpha = { local: true }; const localAlpha = alpha; const savedBeta = beta; void 0'
  const executed = await first.runDurable(session.id, code, functions, { session, recordSession: 'deferred-result', callId: 'local-alpha' })
  assert.equal(executed.isError, false)
  assert.deepEqual(executed.meta[JOURNAL_KEY].completion, { kind: 'return', hasValue: false })
  assert.deepEqual(executed.meta[JOURNAL_KEY].userBindingNames, [
    { name: 'alpha', state: 'local' }, { name: 'beta', state: 'provider', entryId: 'pair' },
  ])
  assert.deepEqual(executed.meta[USER_BINDINGS_META_KEY].entries[0].symbols, ['alpha', 'beta'])
  appendRunCodeEvents(session.events, 'local-alpha', code, executed)
  const catalog = await rpc('list', {}, new AbortController().signal)
  assert.equal(catalog.ok, true)
  const removed = await rpc('remove', { id: 'pair', expectedRevision: catalog.value.revision }, new AbortController().signal)
  assert.equal(removed.ok, true)
  await rememberRequest(first, session, agent)
  const absentCode = 'return [alpha === localAlpha, typeof beta, savedBeta]'
  const absent = await first.runDurable(session.id, absentCode, functions, { session, recordSession: 'deferred-result', callId: 'removed-pair' })
  assert.deepEqual(absent.value, [true, 'undefined', 2])
  appendRunCodeEvents(session.events, 'removed-pair', absentCode, absent)
  assert.equal(initializations, 1)
  const emptyCatalog = await rpc('list', {}, new AbortController().signal)
  const replaced = await rpc('save', {
    intent: 'create', entry: { ...entry, source: entry.source.replace('beta = 2', 'beta = 20') },
    expectedRevision: emptyCatalog.value.revision,
  }, new AbortController().signal)
  assert.equal(replaced.ok, true)
  await rememberRequest(first, session, agent)
  const replacementCode = 'return [alpha === localAlpha, beta, savedBeta]'
  const replacement = await first.runDurable(session.id, replacementCode, functions, { session, recordSession: 'deferred-result', callId: 'replacement-pair' })
  assert.deepEqual(replacement.value, [true, 20, 2])
  assert.equal(initializations, 2)
  assert.deepEqual(replacement.meta[USER_BINDINGS_META_KEY].entries[0].symbols, ['alpha', 'beta'])
  appendRunCodeEvents(session.events, 'replacement-pair', replacementCode, replacement)
  await first.dispose()
  const restored = fixture({ userBindingsEnabled: true })
  t.after(() => restored.dispose())
  await rememberRequest(restored, session, agent)
  const continued = await restored.runDurable(session.id, replacementCode, functions, { session })
  assert.deepEqual(continued.value, [true, 20, 2])
  assert.equal(initializations, 2)
  assert.deepEqual(continued.meta[JOURNAL_KEY].calls, [])
  assert.deepEqual(continued.meta[JOURNAL_KEY].diagnostics, [])
  assert.equal(continued.meta.dshPtcPlusRecoveryBoundaries, undefined)
})

test('contracts unversioned version 5 bindings and preserves resets when the transform is proved', async t => {
  const captured = JSON.parse(await readFile(new URL('./fixtures/user-binding-reuse-v5.json', import.meta.url), 'utf8'))
  for (const provedTransform of [false, true]) for (const scenario of captured.cases) await t.test(`${scenario.name}: proved transform ${provedTransform}`, async t => {
    const home = await mkdtemp(join(tmpdir(), 'ptc-plus-legacy-binding-reuse-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    t.after(() => {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    })
    const session = orderedSurfaceSession(scenario.name)
    const agent = ptcAgent(session.id, session)
    for (const [index, record] of scenario.records.entries()) {
      assert.equal(record.journal.version, 5)
      assert.deepEqual(record.journal.completion, { kind: 'return', hasValue: false })
      // A synthetic current snapshot isolates the historical module-reuse policy.
      const userBindings = provedTransform
        ? createUserBindingsSnapshot(storedUserBindingsDocument(record.userBindings), record.userBindings.revision)
        : record.userBindings
      appendRunCodeEvents(session.events, `legacy-${index}`, record.code, { meta: {
        [JOURNAL_KEY]: { ...record.journal, userBindingsFingerprint: userBindings.fingerprint },
        [USER_BINDINGS_META_KEY]: userBindings,
      } })
    }
    assert.equal(scenario.records.reduce((total, record) => total + record.journal.calls.length, 0), scenario.initializations)
    const { id, name, scope, symbols, purpose, enabled, source } = scenario.records.at(-1).userBindings.entries[0]
    const entry = { id, name, scope, symbols, purpose, enabled, source }
    let dispatches = 0
    for (let generation = 0; generation < 3; generation++) {
      await writeBindingsDocument(home, { entries: [{
        ...entry, purpose: `Current documentation ${generation}.`,
        modelContext: { includeDeclaration: generation % 2 === 0, instructions: `Current prompt ${generation}.` },
      }] })
      const state = fixture({ userBindingsEnabled: true })
      t.after(() => state.dispose())
      await rememberRequest(state, session, agent)
      const probe = provedTransform ? scenario.probe : scenario.probe.replace('[earlier, later,', '[typeof earlier, typeof later,')
      const current = await state.runDurable(session.id, probe, {
        observe: async () => { dispatches++; return null },
      }, { session, recordSession: 'deferred-result', callId: `current-${generation}` })
      assert.equal(current.error, undefined)
      assert.deepEqual(current.value, provedTransform
        ? scenario.expected.map((value, index) => value + (index === 2 ? generation : 0))
        : ['undefined', 'undefined', generation + 1])
      assert.equal(current.meta[JOURNAL_KEY].diagnostics.filter(item => item.code === 'PTC-R002').length,
        !provedTransform && generation === 0 ? 1 : 0)
      assert.equal(dispatches, provedTransform || scenario.initializations === 0 ? 0 : 1)
      assert.equal(current.meta[JOURNAL_KEY].version, JOURNAL_VERSION)
      assert.equal(current.meta[JOURNAL_KEY].userBindingsReusePolicy, 'implementation-v1')
      appendRunCodeEvents(session.events, `current-${generation}`, probe, current)
      await state.dispose()
    }
  })
})

test('contracts missing or unknown reuse policies once and executes the current cell', async t => {
  const captured = JSON.parse(await readFile(new URL('./fixtures/user-binding-reuse-v5.json', import.meta.url), 'utf8'))
  for (const policy of [undefined, 'implementation-v2']) await t.test(String(policy), async t => {
    const home = await mkdtemp(join(tmpdir(), 'ptc-plus-invalid-reuse-policy-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    t.after(() => {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    })
    const records = structuredClone(captured.cases[0].records)
    for (const record of records) {
      record.userBindings = createUserBindingsSnapshot(storedUserBindingsDocument(record.userBindings), record.userBindings.revision)
      record.journal.userBindingsFingerprint = record.userBindings.fingerprint
    }
    records[1].journal.version = 6
    delete records[1].journal.moduleTransform
    if (policy !== undefined) records[1].journal.userBindingsReusePolicy = policy
    const session = orderedSurfaceSession(`invalid-policy-${policy}`)
    const agent = ptcAgent(session.id, session)
    for (const [index, record] of records.entries()) {
      appendRunCodeEvents(session.events, `legacy-${index}`, record.code, { meta: {
        [JOURNAL_KEY]: record.journal, [USER_BINDINGS_META_KEY]: record.userBindings,
      } })
    }
    const { id, name, scope, symbols, purpose, enabled, source } = records[1].userBindings.entries[0]
    await writeBindingsDocument(home, { entries: [{ id, name, scope, symbols, purpose, enabled, source }] })
    for (let generation = 0; generation < 2; generation++) {
      const state = fixture({ userBindingsEnabled: true })
      t.after(() => state.dispose())
      await rememberRequest(state, session, agent)
      const code = 'return [earlier, typeof later, counter.next()]'
      const current = await state.runDurable(session.id, code, {}, { session, recordSession: 'deferred-result', callId: `current-${generation}` })
      assert.equal(current.error, undefined)
      assert.deepEqual(current.value, [1, 'undefined', generation + 2])
      assert.equal(current.meta[JOURNAL_KEY].status, 'durable')
      assert.equal(current.meta[JOURNAL_KEY].diagnostics.filter(item => item.code === 'PTC-R002').length, generation === 0 ? 1 : 0)
      appendRunCodeEvents(session.events, `current-${generation}`, code, current)
      await state.dispose()
    }
  })
})

test('contracts a malformed recorded binding snapshot instead of guessing from disk', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-malformed-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  await writeBindings(home, 1)

  const events = []
  const session = orderedSurfaceSession('user-binding-malformed', events)
  const agent = ptcAgent('user-binding-malformed-agent', session)
  const first = fixture({ userBindingsEnabled: true })
  t.after(() => first.dispose())
  await rememberRequest(first, session, agent)
  const code = 'const shouldNotRecover = defaults.value'
  const result = await first.runDurable(session.id, code, {}, {
    session: session.id,
    recordSession: false,
  })
  const malformed = structuredClone(result)
  malformed.meta[USER_BINDINGS_META_KEY].entries[0].declaration = 'declare const forged: true'
  appendRunCodeEvents(events, 'malformed-binding', code, malformed)
  await first.dispose()

  await writeBindings(home, 2)
  const restored = fixture({ userBindingsEnabled: true })
  t.after(() => restored.dispose())
  await rememberRequest(restored, session, agent)
  const current = await restored.runDurable(
    session.id,
    'return [typeof shouldNotRecover, defaults.value]',
    {},
    { session },
  )
  assert.deepEqual(current.value, ['undefined', 2])
})

test('contracts a durable node when its declared binding snapshot is missing', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-missing-binding-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  await writeBindings(home, 1)

  const events = []
  const session = orderedSurfaceSession('user-binding-missing', events)
  const agent = ptcAgent('user-binding-missing-agent', session)
  const first = fixture({ userBindingsEnabled: true })
  await rememberRequest(first, session, agent)
  const code = 'const missingSnapshotValue = defaults.value'
  const result = await first.runDurable(session.id, code, {}, {
    session: session.id,
    recordSession: false,
  })
  assert.match(result.meta[JOURNAL_KEY].userBindingsFingerprint, /^[a-f0-9]{64}$/)
  const missing = structuredClone(result)
  delete missing.meta[USER_BINDINGS_META_KEY]
  appendRunCodeEvents(events, 'missing-binding', code, missing)
  await first.dispose()

  await writeBindings(home, 2)
  const restored = fixture({ userBindingsEnabled: true })
  t.after(() => restored.dispose())
  await rememberRequest(restored, session, ptcAgent('restored-missing-binding-agent', session))
  const current = await restored.runDurable(
    session.id,
    'return [typeof missingSnapshotValue, defaults.value]',
    {},
    { session },
  )
  assert.deepEqual(current.value, ['undefined', 2])
  assert.equal(current.meta.dshPtcPlusRecoveryBoundaries.length, 1)
})

test('contracts a self-consistent historical snapshot with an invalid identifier and continues once', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-identifier-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  await writeBindings(home, 1)
  const events = []
  const session = orderedSurfaceSession('identifier-recovery', events)
  const agent = ptcAgent('identifier-recovery-agent', session)
  const first = fixture({ userBindingsEnabled: true })
  t.after(() => first.dispose())
  await rememberRequest(first, session, agent)
  const source = 'const historical = defaults.value; return historical'
  const result = structuredClone(await first.runDurable(session.id, source, {}, {
    session: session.id,
    recordSession: false,
  }))
  const snapshot = result.meta[USER_BINDINGS_META_KEY]
  const entry = snapshot.entries[0]
  entry.name = 'defaults '
  entry.declaration = entry.declaration.replace('declare const defaults:', 'declare const defaults :')
  entry.bindings[0] = { ...entry.bindings[0], name: entry.name, declaration: entry.declaration }
  // Recreate the exact wire accepted by a parser that only validates its enclosing declaration.
  const stored = Object.fromEntries(['id', 'name', 'scope', 'symbols', 'purpose', 'enabled', 'source']
    .map(key => [key, entry[key]]))
  entry.fingerprint = createHash('sha256').update(JSON.stringify(stored)).digest('hex')
  snapshot.fingerprint = createHash('sha256')
    .update(JSON.stringify({ revision: snapshot.revision, entries: [entry.fingerprint], transform: snapshot.transform })).digest('hex')
  result.meta[JOURNAL_KEY].userBindingsFingerprint = snapshot.fingerprint
  appendRunCodeEvents(events, 'invalid-identifier', source, result)
  await first.dispose()

  await writeBindings(home, 2)
  const restored = fixture({ userBindingsEnabled: true })
  t.after(() => restored.dispose())
  await rememberRequest(restored, session, agent)
  const currentSource = 'let current = defaults.value; return [typeof historical, current]'
  const current = await restored.runDurable(session.id, currentSource, {}, { session, recordSession: 'deferred-result', callId: 'continued-identifier' })
  assert.deepEqual(current.value, ['undefined', 2])
  assert.equal(current.meta.dshPtcPlusRecoveryBoundaries.length, 1)
  appendRunCodeEvents(events, 'continued-identifier', currentSource, current)
  const next = await restored.runDurable(session.id, 'return current + 1', {}, { session })
  assert.equal(next.value, 3)
  assert.equal(next.meta.dshPtcPlusRecoveryBoundaries, undefined)
})

test('contracts ambient module history before cold initialization and keeps the current calculation available', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-ambient-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  for (const [index, bindingSource] of [
    'export const value = global.Date.now()',
    'const { Date: Clock } = globalThis; export const value = Clock.now()',
  ].entries()) {
    const configured = document(1)
    configured.entries[0].source = bindingSource
    await writeBindingsDocument(home, configured)
    const session = orderedSurfaceSession(`ambient-module-recovery-${index}`)
    const agent = ptcAgent(`ambient-module-agent-${index}`, session)
    const first = fixture({ userBindingsEnabled: true })
    t.after(() => first.dispose())
    await rememberRequest(first, session, agent)
    const source = 'const saved = defaults.value; return undefined'
    const executed = await first.executeRun(session.id, source, {}, {
      session,
      callId: 'ambient-module',
      recordSession: 'deferred-result',
    })
    assert.equal(executed.raw.error, undefined)
    assert.equal(executed.result.meta[JOURNAL_KEY].status, 'volatile')
    assert.equal(executed.result.meta[USER_BINDINGS_META_KEY].entries[0].durability, 'volatile')
    const historical = structuredClone(executed.result)
    historical.meta[JOURNAL_KEY].status = 'durable'
    delete historical.meta[JOURNAL_KEY].volatileReason
    historical.meta[USER_BINDINGS_META_KEY].entries[0].durability = 'durable'
    delete historical.meta[USER_BINDINGS_META_KEY].entries[0].volatileReason
    appendRunCodeEvents(session.events, 'ambient-module', source, historical)
    assert.equal(typeof (await first.run(session.id, 'return saved', {}, {
      session: session.id,
      recordSession: false,
    })).value, 'number')
    await first.dispose()
    await writeBindings(home, 2)
    const restored = fixture({ userBindingsEnabled: true })
    t.after(() => restored.dispose())
    await rememberRequest(restored, session, agent)
    const currentSource = 'const current = defaults.value; return [typeof saved, current]'
    const current = await restored.runDurable(session.id, currentSource, {}, { session, recordSession: 'deferred-result', callId: 'after-ambient-boundary' })
    assert.deepEqual(current.value, ['undefined', 2])
    assert.equal(current.meta.dshPtcPlusRecoveryBoundaries.length, 1)
    appendRunCodeEvents(session.events, 'after-ambient-boundary', currentSource, current)
    const next = await restored.runDurable(session.id, 'return current + 1', {}, { session })
    assert.equal(next.value, 3)
    assert.equal(next.meta.dshPtcPlusRecoveryBoundaries, undefined)
  }
})

test('cold-replays the binding snapshot used by a derived edit cell', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-edit-binding-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  await writeBindings(home, 1)

  const events = []
  const session = appendOnlySession('user-binding-edit-recovery', events)
  session.append('turn/start', { turn: 1 })
  const agent = ptcAgent('user-binding-edit-recovery-agent', session)
  const first = fixture({ userBindingsEnabled: true })
  t.after(() => first.dispose())
  const requestSignal = new AbortController().signal
  await rememberRequest(first, session, agent, requestSignal)
  const source = 'let editedBindingValue = 0; return editedBindingValue'
  const setup = await first.runDurable(session.id, source, {}, { session, recordSession: 'deferred-result', callId: 'binding-edit-source' })
  appendRunCodeEvents(events, 'binding-edit-source', source, setup)

  const edited = await runNestedEditCell(first, { session, agent, signal: requestSignal,
    callId: 'binding-edit-root',
    code: 'return await tools.edit_run_code({ edits: [{ old_string: "= 0", new_string: "= defaults.value" }] })',
  })
  assert.equal(edited.result.isError, false, JSON.stringify(edited.result))
  assert.equal(edited.receipt.accepted, true)
  assert.equal(edited.receipt.scheduled, true)
  const post = edited.result.meta[POST_EDIT_KEY]
  assert.equal(post.meta[USER_BINDINGS_META_KEY].entries[0].source, document(1).entries[0].source)
  const editorStart = events.find(event => event.seq === post.startSeq)
  const editorSettled = events.find(event => event.type === 'tool/ptc-dispatch'
    && event.data.subCallId === editorStart.data.subCallId)
  const derivedStart = events.find(event => event.seq === post.executionStartSeq)
  const derivedSettled = events.find(event => event.type === 'tool/ptc-dispatch'
    && event.data.subCallId === derivedStart.data.subCallId)
  assert.equal(editorStart.data.name, 'edit_run_code')
  assert.equal(editorStart.data.rootCallId, 'binding-edit-root')
  assert.equal(editorSettled.data.isError, false)
  assert.equal(derivedStart.data.name, 'run_code')
  assert.equal(derivedStart.data.parentCallId, 'binding-edit-root')
  assert.equal(derivedSettled.data.isError, false)
  assert.deepEqual(derivedSettled.data.meta[JOURNAL_KEY], post.meta[JOURNAL_KEY])
  assert.equal(events.filter(event => event.type === 'tool/ptc-dispatch-start'
    && event.data.name === 'edit_run_code').length, 1)
  await first.dispose()

  await writeBindings(home, 2)
  const restored = fixture({ userBindingsEnabled: true })
  t.after(() => restored.dispose())
  await rememberRequest(restored, session, ptcAgent('restored-binding-edit-agent', session))
  const result = await restored.runDurable(
    session.id,
    'return [editedBindingValue, defaults.value]',
    { edit_run_code: async () => { throw new Error('cold binding recovery redispatched the editor') } },
    { session },
  )
  assert.deepEqual(result.value, [1, 2])
  assert.equal(events.filter(event => event.type === 'tool/ptc-dispatch-start'
    && event.data.name === 'edit_run_code').length, 1)
})

test('leaves prompt and runtime context unchanged when the capability is disabled or empty', async (t) => {
  const disabled = fixture({ userBindingsEnabled: false })
  t.after(() => disabled.dispose())
  const session = orderedSurfaceSession('disabled-bindings')
  const agent = ptcAgent('disabled-bindings-agent', session)
  const assembly = await rememberRequest(disabled, session, agent)
  assert.equal(assembly.sections.some(item => item.name === 'tools:ptc-plus-user-binding-defaults'), false)
  assert.doesNotMatch(assembly.sections.find(section => section.name === 'tools:sdk').text, /User-global/)
  assert.equal(assembly.contexts.some(item => item.name === 'tools:ptc-plus-user-bindings'), false)
  const result = await disabled.runDurable(session.id, 'return 1', {}, { session })
  assert.equal(Object.hasOwn(result.meta, USER_BINDING_DRAFT_META_KEY), false)
})
