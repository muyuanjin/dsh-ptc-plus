import { apply } from '../index.js'
import { detachedSessionContext, Session } from './host-session-fixture.js'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { recordedSessionEvents as sessionEvents } from './session-observation-fixture.js'
import { normalizeJournal } from '../internal/session-journal.js'
import { readRuntimeMessage } from '../internal/runtime-messages.js'
import { createFixtureExecutionProvider, createHostContext, runHookChain, serviceInjector } from './host-fixture.js'

export const JOURNAL_POLICY = { autoRewriteImports: true, autoStripExports: true, autoSplitRedeclarations: true }

function visibleEventSeqs(events) {
  return events.filter(event => (
    event.type === 'user/message'
    || event.type === 'assistant/message'
    || event.type === 'tool/result'
  )).map(event => event.seq)
}

export function orderedSurfaceSession(id, events = []) {
  const session = { id, events }
  // A Host Session states its committed events through this method; readers that work
  // against a live session are given the same surface here.
  session.snapshotEvents = () => Object.freeze([...session.events])
  session.surface = {
    replaceGeneration: 0,
    get nodes() { return visibleEventSeqs(session.events) },
  }
  return session
}

export function appendOnlySession(id, events = []) {
  return {
    id,
    header: { cwd: process.cwd() },
    surface: {
      replaceGeneration: 0,
      get nodes() { return visibleEventSeqs(events) },
    },
    get events() {
      return Object.freeze([...events])
    },
    // A Host Session states its committed events through this method; readers that work
    // against a live session are given the same surface here.
    snapshotEvents() {
      return Object.freeze([...events])
    },
    append(type, data) {
      const event = Object.freeze({
        type,
        seq: events.length,
        time: events.length,
        data: structuredClone(data),
      })
      events.push(event)
      return event
    },
    appendEvent(event) {
      if (event?.seq !== events.length) throw new Error('fixture event sequence must be contiguous')
      events.push(event)
      return event
    },
  }
}

export async function runNestedEditCell(state, {
  session,
  agent,
  callId,
  code,
  description = 'Edit the previous cell',
  functions = {},
  signal = new AbortController().signal,
  finalizeResult,
  transformNestedResult,
  recordSession,
}) {
  if (Object.hasOwn(functions, 'edit_run_code')) {
    throw new Error('nested editor fixture owns edit_run_code')
  }
  const subCallId = `${callId}:ptc:1`
  let nestedResult
  const bindings = { ...functions, edit_run_code: async dispatchedArgs => {
    const data = { rootCallId: callId, parentCallId: callId, subCallId,
      name: 'edit_run_code', arguments: dispatchedArgs }
    session.append('tool/ptc-dispatch-start', data)
    // A nested dispatch names the root cell it belongs to; this fixture host's registry
    // contract takes that identity as part of the call.
    const original = await state.runTool({
      callId: subCallId, rootCallId: callId, parent: {}, token: Symbol('nested.edit'),
      name: 'edit_run_code', arguments: dispatchedArgs, agent, signal,
    })
    nestedResult = transformNestedResult === undefined
      ? original : transformNestedResult(original)
    session.append('tool/ptc-dispatch', { ...data, isError: nestedResult.isError,
      content: nestedResult.content,
      ...(nestedResult.meta === undefined ? {} : { meta: nestedResult.meta }) })
    if (nestedResult.isError) throw new Error(nestedResult.error.message)
    return nestedResult.value
  } }
  const root = await state.executeRun(session.id, code, bindings, {
    session, callId, description, controller: { signal },
    ...(recordSession === undefined ? {} : { recordSession }),
    ...(finalizeResult === undefined ? {} : { finalizeResult }),
  })
  return { ...root, nestedResult, subCallId, receipt: root.raw.value }
}

function appendSessionEvents(session, appended) {
  if (typeof session.appendEvent === 'function') {
    for (const event of appended) session.appendEvent(event)
    return
  }
  if (typeof session.append === 'function') {
    for (const event of appended) {
      session.append(event.type, event.data, {
        ...(event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp }),
        ...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs }),
      })
    }
    return
  }
  session.events.push(...appended)
}

export function ptcAgent(id, session = { id, events: [] }) {
  const presentation = { mode: undefined, calls: [], disposals: 0 }
  const registration = { calls: [], disposals: 0 }
  const definitions = new Map()
  let inheritedGet = () => undefined
  let inheritedSchemas = () => []
  let agent
  const tools = {
    bindFixtureRegistry(get, schemas) {
      inheritedGet = get
      inheritedSchemas = schemas
    },
    get(name) {
      return definitions.get(name) ?? inheritedGet(name)
    },
    schemas(scope) {
      const inherited = inheritedSchemas(scope).filter(definition => !definitions.has(definition.name))
      return scope === agent ? [...inherited, ...definitions.values()] : inherited
    },
    register(definition) {
      if (definitions.has(definition.name)) throw new Error(`duplicate scoped tool ${definition.name}`)
      definitions.set(definition.name, definition)
      registration.calls.push(definition.name)
      let active = true
      return () => {
        if (!active) return
        active = false
        if (definitions.get(definition.name) === definition) definitions.delete(definition.name)
        registration.disposals += 1
      }
    },
    presentAs(mode) {
      if (presentation.mode !== undefined) {
        throw new Error(`presentation already declared as ${presentation.mode}`)
      }
      presentation.mode = mode
      presentation.calls.push(mode)
      let active = true
      return () => {
        if (!active) return
        active = false
        presentation.mode = undefined
        presentation.disposals += 1
      }
    },
  }
  agent = {
    id,
    session,
    presentation,
    registration,
    ctx: {
      tools,
      inject: serviceInjector({}, () => agent.ctx),
    },
  }
  return agent
}

export function fixture(config = {}, fixtureOptions = {}) {
  const host = createHostContext({ onListener: fixtureOptions.onListener })
  const { listeners, sections, contexts, cleanups } = host
  let disposal
  const upstreamCalls = []
  // Supplied SDK schemas and registered tool definitions are distinct Host
  // contracts. Adapt fixture input once; registry reads never rewrite outputs.
  const sdkDefinitions = new Map((fixtureOptions.schemas ?? []).map(schema => [schema.name,
    { ...schema, output: { schema: schema.output ?? {} } }]))
  const scopedSdkDefinitions = new Map((fixtureOptions.scopedSchemas ?? []).map(schema => [schema.name,
    { ...schema, output: { schema: schema.output ?? {} } }]))
  const defaultSessions = new Map()
  const requestContexts = new Map()
  let nextCallId = 0
  const runCodeDefinition = {
    name: 'run_code',
    description: 'Execute one standalone program.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string', description: 'Standalone program source.' },
        description: { type: 'string', description: 'Program summary.' },
      },
      required: ['code', 'description'],
    },
    output: { schema: {} },
  }
  const definitions = host.toolDefinitions
  definitions.set('run_code', runCodeDefinition)
  // The execution seam the host registers. The current generation resolves a
  // request before running it; the preceding one runs the request as given.
  const seamServiceName = fixtureOptions.seamService ?? 'ptcRuntime'
  const originalRuntime = Object.freeze({
    language: 'typescript',
    isolation: 'process',
    get executionInstructions() {
      return fixtureOptions.executionInstructions ?? 'PROVIDER TEXT'
    },
    get sandboxMode() {
      return fixtureOptions.sandboxMode ?? 'workspace-write'
    },
    get timeout() {
      return { defaultMs: 1_000, maxMs: 2_000 }
    },
    resolve(request) {
      if (fixtureOptions.resolveSeam !== undefined) return fixtureOptions.resolveSeam(request)
      return { ...request, timeoutMs: request.timeoutMs ?? null }
    },
    async run(request) {
      upstreamCalls.push(request)
      if (fixtureOptions.upstreamRun !== undefined) return fixtureOptions.upstreamRun(request)
      return { logs: ['upstream'], value: 'upstream' }
    },
  })
  const runtime = createFixtureExecutionProvider(originalRuntime, seamServiceName)
  // These focused runtime fixtures do not publish SessionStore lifecycles or
  // acquire persisted sessions. Real handback tests use the official store.
  const services = { [seamServiceName]: runtime,
    ...(fixtureOptions.commands === undefined ? {} : { commands: fixtureOptions.commands }),
    ...(fixtureOptions.settings === undefined ? {} : { settings: fixtureOptions.settings }),
    sessions: { list: () => [], flush: async () => false, messageProjections: [], ...fixtureOptions.sessions },
    sessionPersistence: { list: async () => [], open: async () => { throw new Error('No persisted fixture session') } },
    sessionProjections: detachedSessionContext.get('sessionProjections') ?? new SessionProjectionRegistry(detachedSessionContext),
    sessionQuery: { async observeSession(id) {
      const session = defaultSessions.get(id)
      if (session === undefined) throw new Error(`fixture has no observation source for ${id}`)
      const events = sessionEvents(session)
      return { events, header: session.header, cursor: events.length - 1, [Symbol.dispose]() {} }
    } },
  }
  const seamInject = serviceInjector(services, () => ctx)
  const ctx = {
    get(name) { return services[name] ?? this[name] },
    sessionProjections: services.sessionProjections,
    sessionQuery: services.sessionQuery,
    inject(names, callback) {
      if (names.length === 1 && names[0] === 'ptcPlusRpc') {
        if (fixtureOptions.bindingRpc === undefined) return () => {}
        const disposers = []
        callback({ effect(register) {
          const dispose = register()
          disposers.push(dispose)
          return dispose
        }, ptcPlusRpc: {
          register(channel, handler) {
            if (channel.service !== 'ptcPlusCapabilities') fixtureOptions.bindingRpc(handler)
            return () => {}
          },
        } })
        return () => { for (const dispose of disposers.reverse()) dispose() }
      }
      return seamInject(names, callback)
    },
    [seamServiceName]: runtime,
    tools: {
      ctx: undefined,
      get: (name, scope) => scope?.ctx?.tools?.get(name) ?? definitions.get(name)
        ?? sdkDefinitions.get(name),
      register: host.ctx.tools.register,
      async execute(options) {
        const definition = options.agent?.ctx?.tools?.get(options.name) ?? definitions.get(options.name)
        const projectContent = definition?.projectContent?.bind(definition)
        if (options.name === 'run_code') {
          const observed = await executeRun(
            options.agent?.id,
            options.arguments.code,
            options.bindings ?? {},
            {
              session: options.agent?.session,
              callId: options.callId,
              rootCallId: options.rootCallId,
              description: options.arguments.description,
              parent: options.parent,
              recordSession: false,
            },
          )
          return observed.result
        }
        const dispatch = async () => {
          if (definition === undefined || typeof definition.execute !== 'function') {
            return { isError: true, content: [], error: { message: `unknown tool ${options.name}` } }
          }
          try {
            const value = await definition.execute(options.arguments, options)
            return { isError: false, value,
              content: definition.output?.render?.(options.arguments, value) ?? [],
              meta: definition.output?.presentationMeta?.(options.arguments, value) }
          } catch (error) {
            return { isError: true, content: [], error: { message: error.message } }
          }
        }
        const execute = listeners.get('tools/execute')?.[0]
        const dispatched = execute === undefined ? await dispatch() : await execute(options, dispatch)
        const projectedContent = projectContent?.(options, dispatched)
        const projected = projectedContent === undefined ? dispatched : { ...dispatched, content: projectedContent }
        const result = await postExecute(options, projected, definition?.output)
        for (const listener of listeners.get('tools/result') ?? []) await listener(options, result)
        return result
      },
      schemas: scope => (typeof scope?.ctx?.tools?.schemas === 'function'
        ? scope.ctx.tools.schemas(scope)
        : [...definitions.values(), ...(fixtureOptions.schemas ?? [])]).map(({ output, ...schema }) => schema),
    },
    agents: fixtureOptions.agents ?? { list: () => [] },
    systemPrompt: {
      context: host.ctx.systemPrompt.context,
      section: host.ctx.systemPrompt.section,
    },
    on: host.ctx.on,
    effect: host.ctx.effect,
    waterfall(_scope, name, ...args) {
      const fallback = args.pop()
      return runHookChain([...listeners.get(name) ?? []], args, fallback)
    },
  }
  ctx.tools.ctx = ctx
  const invokeSeam = request => (seamServiceName === 'ptcRuntime'
    ? runtime.run(runtime.resolve(request))
    : runtime.run(request))
  // These tests run cells that compile and import modules in-process, and the
  // compute budget counts event-loop active time, including synchronous
  // blocking. A budget tuned for one deployment therefore turns a loaded CI
  // runner into a semantic failure, because runner scheduling inflates the
  // measure the budget reads. The defaults keep that measurement out of what a
  // semantic test asserts; a test that asserts budget or deadline behavior
  // states the budget it asserts. The shipped defaults remain `computeMs`
  // 60_000 and `maxWallMs` 600_000, so this is still far below deployment.
  apply(ctx, {
    // Cell tests isolate language behavior from the user's saved helpers.
    // Binding integration tests explicitly enable their isolated store.
    userBindingsEnabled: false,
    computeMs: 5_000,
    maxWallMs: 20_000,
    maxOldGenerationSizeMb: 64,
    ...config,
  })

  async function postExecute(exec, result, output) {
    const entries = [...listeners.get('tools/post-execute') ?? []]
    const decision = await runHookChain(entries, [exec, result], () => Promise.resolve({ kind: 'accept' }))
    if (decision.kind === 'block') {
      return { isError: true, content: decision.feedback,
        error: { message: decision.feedback.filter(block => block.type === 'text').map(block => block.text).join('\n') },
        ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }) }
    }
    if (Object.hasOwn(decision, 'content') && Object.hasOwn(decision, 'value')) {
      throw new TypeError('tools/post-execute accept decision cannot replace both value and content')
    }
    let accepted = result
    if (Object.hasOwn(decision, 'value')) {
      if (result.isError) throw new TypeError('tools/post-execute cannot replace the value of a failed result')
      accepted = { isError: false, value: decision.value,
        content: output?.render?.(exec.arguments, decision.value) ?? [],
        meta: output?.presentationMeta?.(exec.arguments, decision.value) }
    }
    const additionalContexts = [...result.additionalContexts ?? [], ...decision.additionalContexts ?? []]
    return { ...accepted,
      ...(decision.content === undefined ? {} : { content: decision.content }),
      ...(additionalContexts.length === 0 ? {} : { additionalContexts }) }
  }

  async function executeRun(session, program, functions, options) {
    const execute = listeners.get('tools/execute')[0]
    const controller = options.controller ?? new AbortController()
    let agentSession = options.session
    if (typeof agentSession === 'string') agentSession = defaultSessions.get(agentSession)
    const recordSession = options.recordSession !== false
    const deferResult = options.recordSession === 'deferred-result'
    if (agentSession === undefined) {
      agentSession = defaultSessions.get(session)
      if (agentSession === undefined) {
        agentSession = orderedSurfaceSession(session)
        defaultSessions.set(session, agentSession)
      }
    }
    if (agentSession.id === undefined) agentSession.id = String(session)
    defaultSessions.set(agentSession.id, agentSession)
    const requestContext = requestContexts.get(agentSession.id)
    const signal = options.controller?.signal ?? requestContext?.signal ?? controller.signal
    const callId = options.callId ?? `fixture-call-${++nextCallId}`
    let call
    if (recordSession) {
      const argumentsValue = JSON.stringify({ code: program, description: options.description ?? 'test cell' })
      const currentEvents = sessionEvents(agentSession)
      if (!Array.isArray(currentEvents)) {
        throw new TypeError('fixture session must expose snapshotEvents() or an events array')
      }
      const existingCalls = currentEvents.filter(event => (
        event?.type === 'tool/call'
        && event.data?.callId === callId
        && event.data?.name === 'run_code'
        && !currentEvents.some(candidate => candidate?.type === 'tool/result'
          && candidate.sourceEventSeqs?.includes(event.seq))
      ))
      if (existingCalls.length > 1) {
        throw new Error(`fixture found multiple unpaired run_code calls for callId ${JSON.stringify(callId)}`)
      }
      const [existingCall] = existingCalls
      if (existingCall !== undefined) {
        if (existingCall.data.arguments !== argumentsValue) {
          throw new Error('fixture pending run_code call does not match the requested arguments')
        }
        const assistantSources = currentEvents.filter(event => (
          event?.type === 'assistant/message' && event.seq === existingCall.seq - 1
        ))
        const [assistant] = assistantSources
        const sameIdBlocks = assistant?.data?.message?.content?.filter(block => (
          block?.type === 'tool-call' && block.id === callId
        )) ?? []
        if (assistantSources.length !== 1
          || sameIdBlocks.length !== 1
          || sameIdBlocks[0].name !== 'run_code'
          || sameIdBlocks[0].arguments !== argumentsValue) {
          throw new Error('fixture pending run_code call has no exact assistant source')
        }
        call = { callSeq: existingCall.seq }
      } else {
        const pendingEvents = []
        const localCall = appendRunCodeCall(pendingEvents, callId, program, options.description)
        const offset = currentEvents.length
        for (const event of pendingEvents) {
          event.seq += offset
          event.time += offset
        }
        call = {
          assistantSeq: localCall.assistantSeq + offset,
          callSeq: localCall.callSeq + offset,
        }
        appendSessionEvents(agentSession, pendingEvents)
      }
    }
    let concludesTurn = false
    const deferredContexts = []
    const projectContent = runCodeDefinition.projectContent?.bind(runCodeDefinition)
    const exec = {
      name: 'run_code',
      callId,
      rootCallId: options.rootCallId ?? callId,
      token: Symbol('fixture.tool.execution'),
      ...(options.parent === undefined ? {} : { parent: options.parent }),
      arguments: { code: program, description: options.description ?? 'test cell' },
      signal,
      agent: requestContext?.agent ?? { id: session, session: agentSession },
      concludeTurn() { concludesTurn = true },
      deferContext(context) { deferredContexts.push(context) },
    }
    let raw
    let result = await execute(exec, async () => {
      raw = await invokeSeam({
        program,
        cwd: options.cwd ?? agentSession.header?.cwd,
        bindings: [{
          global: 'tools',
          functions,
          ...(options.toolEmptyObjectMembers === undefined
            ? {}
            : { emptyObjectMembers: options.toolEmptyObjectMembers }),
          errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
        }, ...(options.bindings ?? [])],
        signal,
      })
      if (fixtureOptions.skipNestedPresentationMeta === true && exec.parent !== undefined) deepFreeze(raw.value)
      const meta = fixtureOptions.skipNestedPresentationMeta === true && exec.parent !== undefined
        ? undefined : runCodeDefinition.output.presentationMeta?.({}, raw.value)
      if (raw.error) {
        return { isError: true, content: [], error: { message: raw.error.message }, meta }
      }
      return { isError: false, value: raw.value, content: [], meta,
        ...(concludesTurn ? { concludesTurn: true } : {}) }
    })
    if (deferredContexts.length > 0) {
      result = { ...result, additionalContexts: [...deferredContexts, ...result.additionalContexts ?? []] }
    }
    const projectedContent = projectContent?.(exec, result)
    if (projectedContent !== undefined) result = { ...result, content: projectedContent }
    result = await postExecute(exec, result, runCodeDefinition.output)
    if (options.finalizeResult !== undefined) result = options.finalizeResult(result)
    for (const listener of listeners.get('tools/result') ?? []) await listener(exec, result)
    if (call !== undefined && !deferResult) {
      const resultEvents = []
      appendRunCodeResult(resultEvents, callId, 0, result)
      resultEvents[0].seq = sessionEvents(agentSession).length
      resultEvents[0].time = resultEvents[0].seq
      resultEvents[0].sourceEventSeqs = [call.callSeq]
      appendSessionEvents(agentSession, resultEvents)
    }
    return { raw, result }
  }

  async function run(session, program, functions = {}, options = {}) {
    return (await executeRun(session, program, functions, options)).raw
  }

  async function runDurable(session, program, functions = {}, options = {}) {
    return (await executeRun(session, program, functions, options)).result
  }

  async function assemble(assembly, context = {}, next) {
    const session = context.agent?.session
    if (session !== undefined) {
      if (session.id === undefined) session.id = String(context.agent.id)
      defaultSessions.set(session.id, session)
      requestContexts.set(session.id, context)
    }
    if (context.agent !== undefined) {
      context.agent.ctx ??= {}
      context.agent.ctx.inject ??= serviceInjector({}, () => context.agent.ctx)
    }
    context.agent?.ctx?.tools?.bindFixtureRegistry?.(
      name => definitions.get(name)
        ?? scopedSdkDefinitions.get(name)
        ?? sdkDefinitions.get(name),
      scope => [
        ...definitions.values(),
        ...(fixtureOptions.schemas ?? []),
        ...(scope === context.agent ? fixtureOptions.scopedSchemas ?? [] : []),
      ],
    )
    const initial = Array.isArray(assembly.contexts) ? {
      ...assembly, contexts: [...assembly.contexts, ...contexts],
    } : assembly
    const entries = [...listeners.get('system-prompt/assemble') ?? []]
    return runHookChain(entries, [initial, context], () => (
      next === undefined ? Promise.resolve(initial) : next()
    ))
  }

  async function assembleStep(assembly, context) {
    const session = context.agent?.session
    if (session !== undefined) {
      if (session.id === undefined) session.id = String(context.agent.id)
      defaultSessions.set(session.id, session)
      if (Array.isArray(session.events)) {
        for (let index = 0; index < session.events.length; index += 1) {
          if (!Object.hasOwn(session.events[index], 'seq')) session.events[index].seq = index
        }
      }
    }
    // These legacy test fixtures declare an append-only, fully visible surface.
    // Real compaction and admission behavior is covered with DSH Session/AgentLoop.
    if (session !== undefined && session.surface === undefined && Array.isArray(session.events)) {
      session.snapshotEvents = () => session.events.map((event, index) => ({ seq: index, ...event }))
      session.surface = {
        replaceGeneration: 0,
        get nodes() {
          return session.snapshotEvents().filter(event => ['user/message', 'assistant/message', 'tool/result'].includes(event.type))
            .map(event => event.seq)
        },
      }
    }
    const result = await assemble(assembly, context)
    if (session !== undefined) requestContexts.set(session.id, context)
    const payload = { agent: context.agent, signal: context.signal, turn: 1, step: 1, messages: [] }
    const entries = [...listeners.get('agent/pre-step') ?? []]
    const dispatch = index => entries[index] === undefined
      ? Promise.resolve({ kind: 'enter', messages: [] })
      : entries[index](payload, () => dispatch(index + 1))
    // Legacy fixtures supply synthetic history through sessionQuery. Plugin
    // records must still be written by a real Host Session.
    const writer = Array.isArray(session?.events) ? Session.create(session.id) : undefined
    let decision
    if (writer) context.agent.session = writer
    try {
      decision = await dispatch(0)
    } finally {
      if (writer) {
        context.agent.session = session
        const start = session.events.length
        appendSessionEvents(session, writer.snapshotEvents().map((event, i) => ({ ...event, seq: start + i })))
      }
    }
    return { ...result, messages: decision.messages, ptcContexts: decision.messages.flatMap(message => {
      const record = readRuntimeMessage(message)
      return record?.sections ?? (record?.form === 'notice' ? [{ name: record.name, text: record.text }] : [])
    }) }
  }

  async function stream(options, chunks) {
    const listener = listeners.get('llm/stream')?.[0]
    const source = async function* () { yield* chunks }
    const output = []
    const transformed = listener === undefined ? source() : listener(options, source)
    for await (const chunk of transformed) output.push(chunk)
    return output
  }

  return {
    ctx,
    listeners,
    runtime,
    originalRuntime,
    runCodeDefinition,
    sections,
    upstreamCalls,
    assemble,
    assembleStep,
    stream,
    executeRun,
    // Dispatch one nested call through the contract this fixture host publishes: it accepts
    // one named call with the identity the caller chose, which is what a nested dispatch
    // carries. A host that answers model batches is the product's own adapter's concern.
    runTool: execution => ctx.tools.execute(execution),
    runDurable,
    run,
    async emit(name, value) {
      await Promise.all((listeners.get(name) ?? []).map(listener => listener(value)))
    },
    async dispose() {
      disposal ??= (async () => {
        while (cleanups.length > 0) await cleanups.pop()()
      })()
      await disposal
    },
  }
}

export function appendRunCodeCall(events, callId, code, description = 'test cell') {
  const argumentsValue = JSON.stringify({ code, description })
  const call = { type: 'tool-call', id: callId, name: 'run_code', arguments: argumentsValue }
  const assistantSeq = events.length
  events.push({
    type: 'assistant/message',
    seq: assistantSeq,
    time: assistantSeq,
    surfaceOp: 'append',
    data: {
      turn: 0,
      step: 0,
      message: {
        id: `message-assistant-${callId}`,
        role: 'assistant',
        source: { kind: 'model', provider: 'fixture', model: 'fixture' },
        content: [call],
      },
      // A recorded message keeps the chunks that produced it: the stored shape is what a
      // restored Session and a forked child read back, so the stream that yielded this call
      // is part of the event rather than something only the live loop remembers.
      stream: [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id: callId, name: 'run_code', argumentsDelta: argumentsValue },
        { type: 'block-end', index: 0, block: call },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
    },
  })
  const callSeq = events.length
  events.push({
    type: 'tool/call',
    seq: callSeq,
    time: callSeq,
    data: {
      turn: 0,
      step: 0,
      callId,
      name: 'run_code',
      arguments: argumentsValue,
    },
  })
  return Object.freeze({ assistantSeq, callSeq })
}

export function appendRunCodeResult(events, callId, callSeq, result) {
  const resultSeq = callSeq + 1
  if (events.length > 0 && resultSeq !== events.length) {
    throw new Error('run_code fixture result must immediately follow its call')
  }
  events.push({
    type: 'tool/result',
    seq: resultSeq,
    time: resultSeq,
    sourceEventSeqs: [callSeq],
    surfaceOp: 'append',
    data: {
      // The answering message is a tool-role message that names the call it answers; a
      // restored Session and a forked child validate those fields before replaying it.
      message: {
        id: `message-${callId}`,
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: Array.isArray(result.content) ? result.content : [],
        ...(result.isError === undefined ? {} : { isError: result.isError }),
      },
      ...(result.meta === undefined ? {} : { meta: result.meta }),
    },
  })
  return Object.freeze({ callSeq, resultSeq })
}

export function appendRunCodeEvents(events, callId, code, result, description = 'test cell') {
  const argumentsValue = JSON.stringify({ code, description })
  const [assistant, pendingCall] = events.slice(-2)
  const block = assistant?.data?.message?.content?.[0]
  if (assistant?.type === 'assistant/message'
    && pendingCall?.type === 'tool/call'
    && pendingCall.seq === assistant.seq + 1
    && pendingCall.data?.callId === callId
    && pendingCall.data?.name === 'run_code'
    && pendingCall.data?.arguments === argumentsValue
    && block?.type === 'tool-call'
    && block.id === callId
    && block.name === 'run_code'
    && block.arguments === argumentsValue) {
    return Object.freeze({
      assistantSeq: assistant.seq,
      callSeq: pendingCall.seq,
      ...appendRunCodeResult(events, callId, pendingCall.seq, result),
    })
  }
  const call = appendRunCodeCall(events, callId, code, description)
  return Object.freeze({
    ...call,
    ...appendRunCodeResult(events, callId, call.callSeq, result),
  })
}

export async function runRecordedCell(
  runtime,
  session,
  callId,
  request,
  { description = 'test cell', confirmed = true } = {},
) {
  const pending = []
  const localCall = appendRunCodeCall(pending, callId, request.program, description)
  const currentEvents = sessionEvents(session)
  if (!Array.isArray(currentEvents)) {
    throw new TypeError('recorded cell session must expose snapshotEvents() or an events array')
  }
  const offset = currentEvents.length
  for (const event of pending) {
    event.seq += offset
    event.time += offset
  }
  appendSessionEvents(session, pending)
  const callSeq = localCall.callSeq + offset
  const execution = await runtime.runTentative(
    { id: session.id, session, callId },
    request,
  )
  if (execution.settlement !== undefined) runtime.finalize(execution.settlement, confirmed)
  const recorded = execution.settlement === undefined ? execution.result : {
    ...execution.result,
    meta: { dshPtcPlus: normalizeJournal(execution.settlement.journal) },
  }
  const resultEvents = []
  appendRunCodeResult(resultEvents, callId, 0, recorded)
  resultEvents[0].seq = callSeq + 1
  resultEvents[0].time = callSeq + 1
  resultEvents[0].sourceEventSeqs = [callSeq]
  appendSessionEvents(session, resultEvents)
  return execution.result
}
