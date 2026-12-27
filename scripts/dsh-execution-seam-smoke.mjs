import { sdkDeclarations } from './sdk-declarations.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { executeHostTool, hostSessionFixture, hostToolStep, ptcPresentation } from './dsh-host-contract.mjs'

/**
 * Read the program runtime from the executor's public injections or the older
 * registry's service lookup.
 * @param {string[]} injections - the installed executor's service names.
 * @param {string} registrySource - source of the older registry consumer.
 * @returns {string} the single declared program-runtime service name.
 */
function executionServiceName(injections, registrySource) {
  const names = new Set(injections.filter(name => typeof name === 'string' && name.endsWith('Runtime')))
  for (const match of registrySource.matchAll(/\bget\(\s*["']([A-Za-z_$][\w$]*Runtime)["']\s*\)/g)) names.add(match[1])
  if (names.size !== 1) {
    throw new Error(`dsh-execution-seam-smoke: the installed tool consumers name ${names.size} execution services (${[...names].join(', ') || 'none'})`)
  }
  return [...names][0]
}

async function main() {
  const consumer = process.cwd()
  const pluginSpecifier = process.argv[2] ?? 'dsh-ptc-plus'
  const registryAdapter = process.argv.includes('--registry-adapter')
  const automaticPreset = process.argv.includes('--automatic-preset')
  const managedRegistry = registryAdapter || automaticPreset
  const require = createRequire(join(consumer, 'noop.cjs'))
  const load = name => import(pathToFileURL(require.resolve(name)).href)
  const { Context } = await load('@deepseek-ai/cordis')
  const { default: Loader } = await load('@deepseek-ai/cordis-plugin-loader')
  const { loadOverlayPatches, composeEntries, mountRootInclude } = await load('@deepseek-ai/dsh-app-boot')
  const { ToolRuntime, defineTool } = await load('@deepseek-ai/dsh-tools')
  const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt')
  const { SessionStore, prepare, dataServices } = await hostSessionFixture(load)
  const { SessionQueryEngine } = await load('@deepseek-ai/dsh-session-query')
  const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection')
  const { agentEvents } = await load('@deepseek-ai/dsh-agent')
  const { createScope } = await load('@deepseek-ai/dsh-scope')
  const { createAssistantMessage, createToolResultMessage } = await load('@deepseek-ai/dsh-llm')
  const presentation = ptcPresentation(ToolRuntime)
  const scopedRoot = presentation.kind === 'root-registry'
  if (registryAdapter) assert.ok(scopedRoot)
  const presentationPackage = presentation.kind === 'registry' ? undefined
    : presentation.kind === 'executor' ? '@deepseek-ai/dsh-tool-executor-ptc' : '@deepseek-ai/dsh-tool-registry-ptc'
  const presentationPlugin = presentationPackage === undefined ? undefined : await load(presentationPackage)
  const seamService = presentationPlugin === undefined
    ? executionServiceName([], readFileSync(require.resolve('@deepseek-ai/dsh-tools'), 'utf8'))
    : executionServiceName(presentationPlugin.inject ?? [], '')
  if (!['ptcRuntime', 'codeRuntime'].includes(seamService)) throw new Error(`dsh-execution-seam-smoke: unsupported public provider service ${seamService}`)
  const manifestPath = require.resolve('dsh-ptc-plus/package.json')
  if (process.argv.includes('--retained-preset')) {
    // Prime the real ESM cache at the URLs DSH keeps across a bundle replacement.
    // Only the old adapter's dependency graph sees baseline bytes. The rest of the
    // smoke loads the candidate normally, including the new execution bridge.
    const plugin = pathToFileURL(dirname(manifestPath) + '/').href
    const baseline = pathToFileURL(join(consumer, 'baseline') + '/')
    const hooks = registerHooks({
      load(url, context, next) {
        if (!url.startsWith(plugin)) return next(url, context)
        const source = readFileSync(new URL(url.slice(plugin.length), baseline))
        return { format: 'module', source, shortCircuit: true }
      },
    })
    try {
      await import(plugin + 'internal/ptc-root-adapter.js')
    } finally {
      hooks.deregister()
    }
    const retained = await import(plugin + 'internal/host-tool-sdk.js')
    assert.equal(Object.hasOwn(retained, 'projectHostImage'), false)
    assert.equal(typeof retained.hostBindingValue, 'function')
    console.log('Retained the published 0.5.11 PTC preset for candidate activation')
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const bundlePath = join(dirname(manifestPath), manifest.dsh.bundle.patch)
  const bundle = loadOverlayPatches('dsh', bundlePath)
  const stateKey = '__ptcPlusPublicSeamSmoke'
  const state = globalThis[stateKey] = { runs: [], resolutions: [], originals: [] }
  const runtimeBase = seamService === 'ptcRuntime'
    ? `import { PtcRuntime as Runtime } from ${JSON.stringify(pathToFileURL(require.resolve('@deepseek-ai/dsh-ptc-runtime')).href)}`
    : `import { Service as Runtime } from ${JSON.stringify(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)}`
  const originalEntryId = seamService === 'ptcRuntime' ? 'ptc-runtime' : 'code-runtime'
  const upstreamUrl = 'data:text/javascript,' + encodeURIComponent(`
    ${runtimeBase}
    const state = globalThis[${JSON.stringify(stateKey)}]
    export const name = 'frozen-upstream'
    export function apply(ctx, config) {
      class FrozenOriginal extends Runtime {
        language = 'typescript'
        isolation = 'process'
        get executionInstructions() { return 'provider program guidance' }
        get sandboxMode() { return 'workspace-write' }
        get timeout() { return { defaultMs: 1000, maxMs: 2000 } }
        constructor(ctx) { super(ctx${seamService === 'codeRuntime' ? ", 'codeRuntime'" : ''}); Object.freeze(this) }
        resolve(request) {
          state.resolutions.push(request)
          return Object.freeze({ ...request, cwd: request.cwd ?? config.cwd,
            timeoutMs: request.timeoutMs === undefined ? null : request.timeoutMs })
        }
        async run(spec) { state.runs.push(spec); return { logs: [], value: 'upstream' } }
      }
      state.original = new FrozenOriginal(ctx)
      state.descriptors = Object.getOwnPropertyDescriptors(state.original)
      state.originals.push({ original: state.original, descriptors: state.descriptors })
    }
  `)
  const originalRow = { id: originalEntryId, name: upstreamUrl, config: { cwd: consumer } }
  const rows = composeEntries([[{ insert: [originalRow] }], bundle])
  if (presentation.kind === 'executor') {
    rows.push({ id: 'tool-executor-ptc', name: pathToFileURL(require.resolve(presentationPackage)).href })
  }
  const adapterRow = rows.find(row => row.id === 'ptc-plus-execution')
  const mainRow = rows.find(row => row.id === 'ptc-plus')
  if (adapterRow === undefined || mainRow === undefined) throw new Error('dsh-execution-seam-smoke: bundle lacks public provider composition')
  assert.equal(adapterRow.config.originalEntryId, originalEntryId)
  assert.equal(adapterRow.config.serviceName, seamService)
  adapterRow.name = pathToFileURL(require.resolve(adapterRow.name)).href
  mainRow.name = pathToFileURL(require.resolve(pluginSpecifier)).href
  mainRow.config = { userBindingsEnabled: true, cordisToolsEnabled: false }
  if (scopedRoot) {
    const { CONFIG_DEFAULTS } = await import(pathToFileURL(join(dirname(manifestPath), 'internal/config-spec.js')).href)
    const policy = JSON.parse(CONFIG_DEFAULTS.capabilityPolicy)
    policy.items['tools.execution_smoke_hidden'] = { availability: 'closed' }
    mainRow.config.capabilityManagementEnabled = true
    mainRow.config.capabilityPolicy = JSON.stringify(policy)
  }
  const root = new Context()
  const profile = await mkdtemp(join(consumer, 'ptc-execution-profile-'))
  // The global binding store is part of the session environment, so the proof has to
  // own it: with the feature enabled the default store resolves under DSH_HOME, and
  // an inherited maintainer store would put unmanaged local entries into every cell
  // this smoke asserts on. The temporary profile keeps the proof a statement about
  // the plugin rather than about the machine that ran it.
  process.env.DSH_HOME = join(profile, 'dsh-home')
  let agentScope
  let presetScope
  let preset = {}
  let presetLease
  const presetRow = {
    id: 'automatic-ptc-preset', name: '@deepseek-ai/dsh-agent-preset',
    config: { id: 'automatic-ptc', plugins: [{ id: 'ptc-root', name: '@deepseek-ai/dsh-tool-registry-ptc' }] },
  }
  try {
    root.effect(() => root.provide('agents', { list: () => [] }))
    for (const plugin of [...dataServices, SessionStore, SessionQueryEngine, SessionProjectionRegistry]) {
      let fiber
      root.effect(() => {
        fiber = root.plugin(plugin)
        return () => fiber.dispose()
      })
      await fiber.await()
    }
    await root.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false }).await()
    await root.plugin(ToolRuntime, presentation.kind === 'registry' ? { mode: presentation.mode } : {}).await()
    if (scopedRoot) {
      const requireHost = createRequire(require.resolve('@deepseek-ai/dsh/package.json'))
      await root.plugin(await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-tool-registry-native')).href)).await()
    }
    // Current public tool execution resolves cwd through the official service.
    // Older frozen cohorts have no such package and retain their earlier seam.
    let workingDirectory
    try { workingDirectory = require.resolve('@deepseek-ai/dsh-working-directory') } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
    }
    if (workingDirectory) {
      await root.plugin((await load('@deepseek-ai/dsh-fs-local')).default).await()
      await root.plugin((await import(pathToFileURL(workingDirectory).href)).default,
        { defaultDirectory: consumer }).await()
    }
    await root.plugin(Loader, { baseUrl: pathToFileURL(consumer + '/').href }).await()
    if (automaticPreset) {
      await root.plugin((await load('@deepseek-ai/dsh-agent-preset-registry')).default).await()
      rows.splice(rows.indexOf(mainRow), 0, presetRow)
    }
    const filename = join(profile, 'cordis.json')
    await writeFile(filename, JSON.stringify(rows))
    const include = await mountRootInclude(root, filename)
    const profileTree = include.subtree
    await root.loader.await()
    const main = profileTree.resolve('ptc-plus').fiber
    try {
      await main?.await()
    } catch (error) {
      throw new Error('dsh-execution-seam-smoke: did not install the public execution entry', { cause: error })
    }
    const provider = root.get(seamService)
    const seam = provider?.[Symbol.for('dsh-ptc-plus.execution-seam')]?.()
    if (seam?.active !== true) throw new Error('dsh-execution-seam-smoke: did not install the public execution entry')
    assert.equal(provider.sandboxMode, undefined)
    assert.equal(provider.timeout, undefined)
    assert.notEqual(provider.executionInstructions, state.original.executionInstructions)
    assert.equal(Object.isFrozen(state.original), true)
    assert.deepEqual(Object.getOwnPropertyDescriptors(state.original), state.descriptors)
    const spec = Object.freeze({
      program: 'return 1', bindings: Object.freeze([]), cwd: consumer,
      timeoutMs: null, sandboxPolicy: Object.freeze({ mode: 'read-only' }),
    })
    assert.equal((await provider.run(spec)).value, 'upstream')
    assert.equal(state.runs.at(-1), spec)
    assert.deepEqual(state.resolutions, [])
    assert.equal(provider.language, 'typescript')
    assert.equal(provider.isolation, 'worker-thread')
    if (scopedRoot) {
      if (automaticPreset) {
        const declaration = profileTree.resolve(presetRow.id).fiber
        await declaration.await()
        presetLease = await root.get('agentPresets').acquireScope('automatic-ptc')
        preset = presetLease.key
        assert.equal(declaration.rawConfig.plugins[0].name, '@deepseek-ai/dsh-tool-registry-ptc')
        assert.equal(declaration.effectiveConfig.plugins[0].name, 'dsh-ptc-plus/ptc-root-adapter')
        assert.equal(JSON.parse(readFileSync(filename, 'utf8')).find(row => row.id === presetRow.id)
          .config.plugins[0].name, '@deepseek-ai/dsh-tool-registry-ptc')
      } else {
        presetScope = createScope(root, preset)
        const ptcRoot = registryAdapter ? await load(`${pluginSpecifier}/ptc-root-adapter`) : presentationPlugin
        await presetScope.ctx.plugin(ptcRoot).await()
      }
    }
    const attachment = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png',
      width: 32, height: 16, bytes: 100 }
    if (scopedRoot) {
      root.effect(() => root.provide('attachments', { imageHostPath: () => join(consumer, 'sample.png') }))
      root.effect(() => root.get('tools').register(defineTool({
        name: 'read_image', description: 'Read the fixture image.',
        parameters: { file_path: { type: 'string', required: true } },
        output: { schema: { type: 'number' }, render: () => [{ type: 'image', attachment }] },
        execute() { return 1 },
      })))
      root.effect(() => root.get('tools').register(defineTool({
        name: 'execution_smoke_gallery', description: 'Return a nested image.',
        parameters: {},
        output: {
          schema: { type: 'array', items: { type: 'json' } },
          render: () => [{ type: 'image', attachment }],
        },
        execute() { return [{ type: 'image', attachment: { attachmentId: attachment.attachmentId } }] },
      })))
    }
    let nativeCalls = 0
    const native = defineTool({
      name: 'execution_smoke_echo', description: 'Return the supplied number.',
      parameters: { value: { type: 'number', required: true } },
      output: { schema: { type: 'number' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      execute({ value }) { nativeCalls += 1; return value },
    })
    const unregisterNative = root.effect(() => root.get('tools').register(native))
    let emptyCalls = 0
    root.effect(() => root.get('tools').register(defineTool({
      name: 'execution_smoke_empty', description: 'Return a number without inputs.',
      parameters: {},
      output: native.output,
      execute() { emptyCalls += 1; return 42 },
    })))
    if (scopedRoot) root.effect(() => root.get('tools').register({ ...native, name: 'execution_smoke_hidden' }))
    assert.throws(() => root.get('tools').register({ ...native, name: 'run_code' }), /reserved/)
    const sessions = root.get('sessions')
    const session = prepare(sessions, 'public-provider-execution', { meta: { cwd: consumer } })
    root.effect(() => sessions.enter(session))
    sessions.announce(session)
    const agent = { id: 'public-provider-agent', session }
    root.effect(() => {
      agentScope = createScope(root, agent, scopedRoot && !automaticPreset ? { parent: preset } : undefined)
      agent.ctx = agentScope.ctx
      return () => agentScope.dispose()
    })
    if (automaticPreset) await root.get('agentPresets').mount(agentScope.ctx, 'automatic-ptc')
    const signal = new AbortController().signal
    session.append('turn/start', { turn: 1 })
    await agentEvents(root, agent).serial('agent/created', { source: 'startup', signal })
    const enterStep = step => agentEvents(root, agent).waterfall('agent/pre-step', {
      agent, messages: [], turn: 1, step, signal,
    }, async () => ({ kind: 'enter', messages: [] }))
    const assemble = async () => {
      const toolStep = await hostToolStep(load, root.get('tools'), agent)
      const assembly = await root.get('systemPrompt').assemble({ agent, scope: agent, signal, toolStep })
      return { assembly, toolStep }
    }
    const { assembly: initialAssembly } = await assemble()
    await enterStep(1)
    const stablePrompt = assembly => JSON.stringify({ sections: assembly.sections, tools: assembly.tools })
    const systemText = initialAssembly.sections.map(section => section.text).join('\n\n')
    assert.match(systemText, /Cells support TypeScript, top-level await, return, static import and top-level export/)
    assert.doesNotMatch(systemText, /erasable syntax only|no `enum` or namespaces/)
    assert.deepEqual(initialAssembly.tools.map(tool => tool.name), ['run_code'])
    const editorSdk = initialAssembly.sections.find(section => section.name === 'tools:sdk')?.text
    if (scopedRoot) {
      assert.equal(editorSdk.includes('declare const capabilities:'), managedRegistry)
      assert.equal(editorSdk.includes('execution_smoke_hidden'), !managedRegistry)
      assert.equal(systemText.includes('Pass an explicit argument object to native tools'), !managedRegistry)
    }
    assert.match(sdkDeclarations(editorSdk).get('edit_run_code'), /^\{/)
    for (const [field, type] of [['old_string', 'string'], ['new_string', 'string'],
      ['pattern', 'string'], ['flags', 'string'], ['replacement', 'string'],
      ['expected_matches', 'number'], ['accepted', 'boolean'], ['scheduled', 'boolean']]) {
      assert.match(editorSdk, new RegExp(`\\b${field}\\??: ${type}`))
    }
    assert.match(editorSdk, /regex_edits\??:/)
    assert.doesNotMatch(editorSdk, /edit_run_code: unknown/)
    assert.equal(root.get('tools').get('edit_run_code'), undefined, 'editor must remain agent scoped')
    // The transport schema is whatever the assembled request publishes, not a
    // registry registration: a host may keep it inside its tool executor.
    const runParameters = initialAssembly.tools.find(tool => tool.name === 'run_code').parameters
    let step = 0
    const invoke = async (name, callId, args) => {
      step += 1
      session.append('step/start', { turn: 1, step })
      const { assembly, toolStep } = await assemble()
      await enterStep(step)
      assert.deepEqual(assembly.tools.map(tool => tool.name), ['run_code'])
      assert.match(sdkDeclarations(assembly.sections.find(section => section.name === 'tools:sdk')?.text).get('edit_run_code'), /^\{/)
      if (step === 2) assert.equal(stablePrompt(assembly), stablePrompt(initialAssembly))
      const argumentsValue = JSON.stringify(args)
      session.append('assistant/message', {
        turn: 1, step,
        message: createAssistantMessage({
          source: { provider: 'local-contract', model: 'deterministic' },
          content: [{ type: 'tool-call', id: callId, name, arguments: argumentsValue }],
        }),
        stream: [
          { type: 'chunk', time: 0, chunk: { type: 'tool-call-start', index: 0, id: callId, name } },
          { type: 'chunk', time: 1, chunk: { type: 'tool-call-delta', index: 0, id: callId, arguments: argumentsValue } },
          { type: 'chunk', time: 2, chunk: { type: 'tool-call-end', index: 0, id: callId } },
        ],
      }, { surfaceOp: 'append' })
      const call = session.append('tool/call', { turn: 1, step, callId, name, arguments: argumentsValue })
      const result = await executeHostTool(root.get('tools'), { name, callId, arguments: args, agent, signal, toolStep })
      session.append('tool/result', {
        turn: 1, step,
        message: createToolResultMessage({ callId, content: result.content, isError: result.isError }),
        ...(result.meta === undefined ? {} : { meta: result.meta }),
        ...(result.error === undefined ? {} : { error: result.error }),
      }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
      session.append('step/end', { turn: 1, step })
      return result
    }
    const first = await invoke('run_code', 'first-cell', {
      code: 'let shared = await tools.execution_smoke_echo({ value: 40 }); return shared', description: 'Initialize shared state',
    })
    assert.equal(first.isError, false, JSON.stringify(first))
    assert.deepEqual(first.value, { logs: [], result: 40 })
    const second = await invoke('run_code', 'second-cell', { code: 'shared += 2; return shared', description: 'Continue shared state' })
    assert.equal(second.isError, false, JSON.stringify(second))
    assert.deepEqual(second.value, { logs: [], result: 42 })
    originalRow.config = { cwd: consumer, profileTag: 'reloaded' }
    await profileTree.resolve(originalEntryId).update({ config: originalRow.config })
    await root.loader.await()
    assert.equal(root.get(seamService), provider)
    assert.equal(seam.active, true)
    assert.equal(state.originals.length, 2)
    const edited = await invoke('run_code', 'derived-cell', {
      code: 'return await tools.edit_run_code({ edits: [{ old_string: "+= 2", new_string: "+= 1" }] })',
      description: 'Revise the preceding cell',
    })
    assert.equal(edited.isError, false, JSON.stringify(edited))
    assert.equal(edited.value.result.accepted, true, JSON.stringify(edited))
    assert.equal(edited.value.result.scheduled, true, JSON.stringify(edited))
    assert.match(edited.value.logs.at(-1), /edit_run_code settled/)
    assert.ok(edited.content.some(block => block.type === 'text' && block.text === '43'),
      'root presentation must include the Host-rendered derived value')
    assert.doesNotMatch(JSON.stringify(edited.content), /temporary environment/)
    assert.ok(edited.meta?.dshPtcPlusPostEdit)
    const continued = await invoke('run_code', 'after-edit', { code: 'return shared', description: 'Read edited state' })
    assert.equal(continued.isError, false, JSON.stringify(continued))
    assert.deepEqual(continued.value, { logs: [], result: 43 })
    const failedEditor = await invoke('run_code', 'failed-editor', {
      code: 'await tools.edit_run_code({ edits: [{ old_string: "return shared", new_string: "return ++shared" }] }); throw new Error("editor failed")',
      description: 'Fail after accepting a revision',
    })
    assert.equal(failedEditor.isError, true)
    assert.match(failedEditor.error.message, /editor failed/)
    assert.ok(failedEditor.meta?.dshPtcPlusPostEdit)
    assert.match(JSON.stringify(failedEditor.content), /edit_run_code settled/)
    assert.ok(failedEditor.content.some(block => block.type === 'text' && block.text === '44'))
    const afterFailure = await invoke('run_code', 'after-failed-editor', {
      code: 'return shared', description: 'Read the revision after its parent failed',
    })
    assert.deepEqual(afterFailure.value, { logs: [], result: 44 })
    assert.equal(nativeCalls, 1)
    for (const [id, code, value, text] of [
      ['printed-cell', 'console.log("first"); console.log("second"); return false', { logs: ['first', 'second'], result: false }, 'first\nsecond\nfalse'],
      ['printed-no-value', 'const logged = (console.log("first"), console.log("second"));', { logs: ['first', 'second'] }, 'first\nsecond'],
      ['printed-blank', 'console.log(); return false', { logs: [''], result: false }, 'false'],
    ]) {
      const printed = await invoke('run_code', id, { code, description: 'Preserve output and completion' })
      assert.equal(printed.isError, false, JSON.stringify(printed))
      assert.deepEqual(printed.value, value)
      assert.equal(printed.content.map(block => block.text).join('\n'), text)
    }
    if (scopedRoot) {
      const read = await invoke('run_code', 'stored-image', {
        code: 'const picture = await tools.read_image({ file_path: "sample.png" }); return picture.width',
        description: 'Store an image without showing it',
      })
      assert.equal(read.isError, false, JSON.stringify(read.error))
      assert.equal(read.value.result, attachment.width)
      assert.ok(!read.content.some(block => block.type === 'image'))
      const shown = await invoke('run_code', 'selected-image', {
        code: 'inspect("before", picture, "after"); return picture.height', description: 'Show the stored image',
      })
      assert.equal(shown.isError, false, JSON.stringify(shown.error))
      assert.deepEqual(shown.content.filter(block => block.type === 'image'), [{ type: 'image', attachment }])
      assert.equal(shown.value.result, attachment.height)
      assert.match(shown.content.map(block => block.text).join(''), /before[\s\S]*after[\s\S]*16/)
      const gallery = await invoke('run_code', 'nested-image', {
        code: 'const gallery = await tools.execution_smoke_gallery({}); inspect(gallery[0])',
        description: 'Select a nested image from a general tool',
      })
      assert.equal(gallery.isError, false, JSON.stringify(gallery.error))
      assert.deepEqual(gallery.content.filter(block => block.type === 'image'), [{ type: 'image', attachment }])
    }
    const failedAfterPrint = await invoke('run_code', 'failed-after-print', {
      code: 'console.log("first"); console.log("second"); throw new Error("printed failure")', description: 'Preserve output on failure',
    })
    assert.equal(failedAfterPrint.isError, true)
    assert.match(failedAfterPrint.error.message, /Captured output:\nfirst\nsecond/u)
    const syntax = await invoke('run_code', 'runtime-ts', {
      code: 'enum Kind { Answer=42 }; namespace Answer { export const value=Kind.Answer }; return Answer.value',
      description: 'Compute with TypeScript runtime forms',
    })
    assert.equal(syntax.isError, false, JSON.stringify(syntax))
    assert.deepEqual(syntax.value, { logs: [], result: 42 })
    for (const [id, code, expected] of [
      ['direct-bigint', 'return {big:9007199254740993n,count:1}', '{big: 9007199254740993n, count: 1}'],
      ['child-bigint', 'const child=await code.run({code:"return 2n",description:"Compute integer"}); return {type:typeof child.result,next:child.result+1n===3n}', {type:'bigint',next:true}],
      ['child-cycle', 'const child=await code.run({code:"const x={count:1};x.self=x;return x",description:"Compute graph"}); return {type:typeof child.result,self:child.result.self===child.result}', {type:'object',self:true}],
    ]) {
      const result = await invoke('run_code', id, {code,description:'Check value boundary'})
      assert.equal(result.isError, false, JSON.stringify(result))
      assert.deepEqual(result.value, {logs:[],result:expected})
    }
    for (const [id, code, message] of [
      ['explicit-json', 'return JSON.stringify({big:2n})', /Do not know how to serialize a BigInt/],
      ['mixed-arithmetic', 'return 2n+1', /Cannot mix BigInt and other types/],
      ['native-bigint', 'return tools.execution_smoke_echo({value:2n})', /lossless JSON/],
      ['native-date', 'return tools.execution_smoke_echo({value:new Date(0)})', /parameter was not dispatched[^]*Date/],
    ]) {
      const result = await invoke('run_code', id, {code,description:'Check rejected value boundary'})
      assert.equal(result.isError, true, JSON.stringify(result))
      assert.match(JSON.stringify(result), message)
    }
    assert.equal(nativeCalls, 1, 'invalid native arguments must not dispatch')
    for (const [id, argument, accepted] of [
      ['empty-object', '{}', true],
      ['omitted-argument', '', !scopedRoot || managedRegistry],
      ['explicit-undefined', 'undefined', false],
    ]) {
      const result = await invoke('run_code', id, {
        code: `return tools.execution_smoke_empty(${argument})`,
        description: 'Check the native argument boundary',
      })
      assert.equal(result.isError, !accepted, JSON.stringify(result))
      if (accepted) assert.deepEqual(result.value, { logs: [], result: 42 })
      else assert.match(JSON.stringify(result), /lossless JSON/u)
    }
    assert.equal(emptyCalls, scopedRoot && !managedRegistry ? 1 : 2)
    const { assembly: finalAssembly } = await assemble()
    assert.equal(stablePrompt(finalAssembly), stablePrompt(initialAssembly))
    const rejected = await invoke('run_code', 'schema-rejection', { code: 1, description: 'Invalid code type' })
    assert.equal(rejected.isError, true)
    assert.equal(nativeCalls, 1)
    assert.equal(state.runs.length, 1, 'session execution must not delegate to the frozen original')
    assert.deepEqual(finalAssembly.tools.find(tool => tool.name === 'run_code').parameters, runParameters)
    assert.equal(root.get('tools').get(native.name), native)
    if (scopedRoot) assert.equal(root.get('tools').get(native.name, agent), undefined)
    if (managedRegistry) {
      const managed = await invoke('run_code', 'managed-tool-inventory', {
        code: `const found = await capabilities.inspect({ symbols: ['tools.execution_smoke_echo', 'tools.execution_smoke_hidden'] });
          return [typeof tools.execution_smoke_hidden, found.symbols.map(item => item.name), found.symbols[0]?.returns]`,
        description: 'Inspect the admitted tool and check the configured closure',
      })
      assert.equal(managed.isError, false, JSON.stringify(managed))
      assert.deepEqual(managed.value, { logs: [], result: ['undefined', ['execution_smoke_echo'], { type: 'number' }] })
    }
    if (registryAdapter) {
      const { assembly: pinnedAssembly, toolStep: capturedStep } = await assemble()
      unregisterNative()
      const streamedToolName = async assembly => {
        const block = { type: 'tool-call', id: 'captured-binding-call', name: native.name, arguments: '{"value":42}' }
        const stream = root.waterfall(root, 'llm/stream', { sessionId: session.id, signal, tools: assembly.tools }, async function* () {
          yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
          yield { type: 'block-end', index: 0, block }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        })
        for await (const chunk of stream) if (chunk.type === 'block-end') return chunk.block.name
      }
      await enterStep(step)
      assert.equal(await streamedToolName(pinnedAssembly), 'run_code')
      const capturedAssembly = await root.get('systemPrompt').assemble({ agent, scope: agent, signal, toolStep: capturedStep })
      const capturedSdk = capturedAssembly.sections.find(section => section.name === 'tools:sdk').text
      assert.match(capturedSdk, /Return the supplied number/u)
      const { assembly: nextAssembly } = await assemble()
      await enterStep(step)
      assert.equal(await streamedToolName(nextAssembly), native.name)
      root.effect(() => root.get('tools').register(native))

      let includedRoots
      const offered = new WeakMap()
      const offer = definition => {
        if (definition === undefined) return undefined
        if (!offered.has(definition)) {
          offered.set(definition, Object.defineProperty(
            Object.create(Object.getPrototypeOf(definition), Object.getOwnPropertyDescriptors(definition)),
            'origin', { value: definition },
          ))
        }
        return offered.get(definition)
      }
      const tools = presetScope.ctx.get('tools')
      const placementKey = typeof tools.setHosts === 'function' ? 'host' : 'environment'
      presetScope.ctx.effect(() => (tools.setHosts ?? tools.setEnvironments).call(tools, {
        include(roots) {
          includedRoots = roots
          return () => { includedRoots = undefined }
        },
        get: (name, scope) => offer(includedRoots.get(name, scope)),
        getAll: scope => includedRoots.getAll(scope).map(offer),
      }))
      const offeredRun = root.get('tools').get('run_code', agent)
      assert.ok(offeredRun.origin)
      assert.equal(offeredRun[placementKey], 'bound')
      const target = await invoke('run_code', 'shadow-edit-target', {
        code: 'let shadowValue = 41; return shadowValue',
        description: 'Initialize the editable value before changing roots',
      })
      assert.equal(target.isError, false, JSON.stringify(target))
      let enclosingExecution
      let sawDerivedExecution = false
      root.on('tools/pre-execute', async (exec, next) => {
        if (exec.callId === 'shadow-root-during-edit') {
          enclosingExecution = exec
          assert.equal(exec.definition, root.get('tools').get('run_code', agent))
        }
        if (exec.rootCallId === 'shadow-root-during-edit' && exec.name === 'edit_run_code') {
          const accepted = enclosingExecution.definition
          await agentScope.ctx.plugin(presentationPlugin).await()
          assert.notEqual(root.get('tools').get('run_code', agent), accepted)
          assert.equal(root.get('tools').get('run_code', preset), accepted)
        }
        if (exec.parent !== undefined && exec.rootCallId === 'shadow-root-during-edit' && exec.name === 'run_code') {
          assert.equal(exec.parent.token, enclosingExecution.token)
          assert.equal(Object.hasOwn(exec.parent, placementKey), true)
          assert.equal(exec.parent[placementKey], enclosingExecution[placementKey])
          assert.equal(exec[placementKey], enclosingExecution[placementKey])
          assert.equal(exec.definition, enclosingExecution.definition)
          sawDerivedExecution = true
        }
        return next()
      })
      const updated = await invoke('run_code', 'shadow-root-during-edit', {
        code: `if (tools.execution_smoke_hidden) throw new Error('The closed tool was delivered');
          return tools.edit_run_code({ edits: [{ old_string: '41', new_string:
            "42; if (tools.execution_smoke_hidden) throw new Error('The derived cell received a closed tool')" }] })`,
        description: 'Edit using the admitted root after another root is selected',
      })
      assert.equal(updated.isError, false, JSON.stringify(updated))
      assert.equal(updated.value.result.scheduled, true)
      assert.equal(sawDerivedExecution, true)
      assert.ok(updated.meta?.dshPtcPlusPostEdit, JSON.stringify(updated))
      const nextRoot = await invoke('run_code', 'step-after-root-change', {
        code: 'return [shadowValue, typeof tools.execution_smoke_hidden]',
        description: 'Check the next step uses the new root',
      })
      assert.equal(nextRoot.isError, false, JSON.stringify(nextRoot))
      assert.deepEqual(nextRoot.value, { logs: [], result: [42, 'function'] })
    } else if (scopedRoot && !automaticPreset) {
      const fallback = await invoke('run_code', 'stock-root-fallback', {
        code: 'return typeof tools.execution_smoke_hidden', description: 'Check the stock root retains its Host bindings',
      })
      assert.equal(fallback.isError, false, JSON.stringify(fallback))
      assert.deepEqual(fallback.value, { logs: [], result: 'function' })
      const inventory = await invoke('run_code', 'stock-root-unavailable-inventory', {
        code: 'return await capabilities.inspect()', description: 'Check the stock root diagnoses unavailable inventory',
      })
      assert.equal(inventory.isError, true)
      assert.match(inventory.error.message, /does not expose the selected PTC registry’s program tool definitions/u)
    }
    assert.deepEqual(Object.getOwnPropertyDescriptors(state.original), state.descriptors)
    for (const record of state.originals) assert.deepEqual(Object.getOwnPropertyDescriptors(record.original), record.descriptors)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    // Observe registered units through the installed Host's public snapshot API.
    const projections = root.get('sessionProjections')
    for (const key of ['ptcPlusSessionLog', 'ptcPlusRepl', 'ptcPlusBindingDraft']) {
      const registered = typeof session.readonlyView?.().getState === 'function'
        ? session.readonlyView().getState(key)?.meta.registered
        : Object.hasOwn(projections.checkpoint(session), key)
      assert.equal(registered, true, `the ${key} projection must register on the installed registry`)
    }
    await agentScope.dispose()
    await presetLease?.[Symbol.asyncDispose]()
    presetLease = undefined
    await profileTree.resolve('ptc-plus').update({ disabled: true })
    await root.loader.await()
    if (automaticPreset) {
      assert.equal(profileTree.resolve(presetRow.id).fiber.effectiveConfig.plugins[0].name,
        '@deepseek-ai/dsh-tool-registry-ptc')
    }
    assert.equal(root.get(seamService).executionInstructions, 'provider program guidance')
    assert.equal(root.get(seamService).isolation, 'process')
    assert.equal(root.get(seamService).sandboxMode, 'workspace-write')
    assert.deepEqual(root.get(seamService).timeout, { defaultMs: 1000, maxMs: 2000 })
    await profileTree.resolve('ptc-plus').update({ disabled: false })
    await root.loader.await()
    if (automaticPreset) {
      assert.equal(profileTree.resolve(presetRow.id).fiber.effectiveConfig.plugins[0].name,
        'dsh-ptc-plus/ptc-root-adapter')
    }
    assert.equal(root.get(seamService).timeout, undefined)
    await profileTree.root.update([{ ...originalRow, isolate: null }])
    await root.loader.await()
    assert.ok(root.get(seamService))
    assert.equal(root.get(seamService).executionInstructions, 'provider program guidance')
    assert.equal((await root.get(seamService).run(spec)).value, 'upstream')
    assert.deepEqual(Object.getOwnPropertyDescriptors(state.original), state.descriptors)
    console.log('official profile Include bundle/provider execution installed; frozen original preserved; session run_code/edit_run_code continuous state proved; disable/re-enable/uninstall delegated')
    if (registryAdapter) console.log('PTC Plus registry adapter exposed the admitted tool contract and enforced a capability closure')
    if (automaticPreset) console.log('Official preset automatically acquired structured capabilities; raw configuration preserved; disable/re-enable restored the declared root')
  } finally {
    await agentScope?.dispose()
    await presetScope?.dispose()
    await presetLease?.[Symbol.asyncDispose]()
    await root.fiber.dispose()
    await rm(profile, { recursive: true, force: true })
    delete globalThis[stateKey]
  }
}

main().catch(error => {
  // A wrapped host failure keeps its cause; report it, or the smoke names a
  // symptom the reader cannot act on.
  console.error(error.stack ?? error.message)
  if (error.cause !== undefined) console.error(error.cause?.stack ?? String(error.cause))
  process.exitCode = 1
})
