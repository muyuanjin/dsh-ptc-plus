import assert from 'node:assert/strict'
import { Context as CordisContext } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { after } from 'node:test'
import { apply, Config, inject } from '../index.js'
import { CONFIG_FIELDS, CONFIG_GROUPS, CONFIG_MODULES, SETTINGS_NAMESPACE } from '../internal/config-spec.js'
import { resolveConfig } from '../internal/runtime-config.js'
import { executionPolicies } from '../internal/binding-update-policy.js'
import { detachedSessionContext, Session } from './host-session-fixture.js'
import { readCapabilityContextMessage } from '../internal/capability-environment.js'
import { readRuntimeMessage, runtimeStateMessage } from '../internal/runtime-messages.js'
import { createFixtureExecutionProvider, createFixtureSessionServices, createHostContext, describeSections, executionInstalled, runHookChain, serviceInjector } from './host-fixture.js'

// Default-enabled bindings must read an isolated store, never the user's helpers.
const previousDshHome = process.env.DSH_HOME
const settingsTestHome = await mkdtemp(join(tmpdir(), 'ptc-settings-'))
process.env.DSH_HOME = settingsTestHome
after(async () => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  await rm(settingsTestHome, { recursive: true, force: true })
})

const TEST_CORDIS_TOOL_NAMES = Object.freeze([
  'cordis_test_inspect',
  'cordis_test_run',
])
const require = createRequire(import.meta.url)
const CORDIS_PRESET_PATH = join(
  dirname(require.resolve('@deepseek-ai/dsh-agent-preset/package.json')),
  'cordis.yml',
)
const CORDIS_SKILL_DIRECTORY = join(dirname(CORDIS_PRESET_PATH), 'skills')
const CORDIS_SKILL_NAME = 'dsh-doc'

function errorMessages(error) {
  return error instanceof AggregateError
    ? error.errors.flatMap(errorMessages)
    : [error?.message]
}

function settingsScope(value) {
  let current = value
  const watchers = []
  const patches = []
  const mutateOps = []
  const commit = next => {
    const previous = current
    current = next
    for (const callback of watchers) callback(current, previous)
  }
  return {
    get: () => current,
    watch: callback => {
      watchers.push(callback)
      return () => {}
    },
    set(next) {
      commit(next)
    },
    async update(patch) {
      patches.push(patch)
      commit({ ...current, ...patch })
    },
    // The service's own field edits: `unset` removes the field, `set` replaces it.
    async mutate(ops) {
      const next = { ...current }
      for (const operation of ops) {
        mutateOps.push(operation)
        if (operation.op === 'unset') delete next[operation.path[0]]
        else next[operation.path[0]] = operation.value
      }
      commit(next)
    },
    watchers,
    patches,
    mutateOps,
  }
}

test('shared service injection waits for every requested public service', async () => {
  const context = { tools: {} }
  const services = { sessionProjections: {} }
  const inject = serviceInjector(services, () => context)
  let activations = 0
  inject(['sessionProjections', 'commands'], () => { activations += 1 })
  assert.equal(activations, 0)
  context.commands = {}
  inject(['sessionProjections', 'commands', 'tools'], value => {
    assert.equal(value.tools, context.tools)
    assert.equal(value.sessionProjections, services.sessionProjections)
    assert.equal(value.commands, context.commands)
    assert.equal(value.get('sessionProjections'), services.sessionProjections)
    activations += 1
  })
  assert.equal(activations, 1)
  assert.deepEqual(await inject.settle(), [])
  const registry = {}
  const publicReader = serviceInjector({}, () => ({ get: name => name === 'registry' ? registry : undefined }))
  publicReader(['registry'], value => {
    assert.equal(value.registry, registry)
    assert.equal(value.get('registry'), registry)
  })
})

test('released injection scopes reject late effects, listeners and child registrations', async () => {
  const host = createHostContext()
  const inject = serviceInjector({ tools: host.ctx.tools }, () => host.ctx)
  let resume
  let effects = 0
  let children = 0
  const suspended = new Promise(resolve => { resume = resolve })
  const dispose = inject(['tools'], async scope => {
    await suspended
    assert.throws(() => scope.on('late/event', () => {}), /lifetime disposed/)
    assert.throws(() => scope.effect(() => { effects += 1; return () => {} }), /lifetime disposed/)
    assert.throws(() => scope.inject(['tools'], child => {
      children += 1
      child.on('late/child', () => {})
    }), /lifetime disposed/)
  })
  await dispose()
  resume()
  assert.deepEqual(await inject.settle(), [])
  await dispose()
  assert.equal(host.listeners.size, 0)
  assert.equal(effects, 0)
  assert.equal(children, 0)
})

test('shared service injection releases registrations with its injected lifetime', async () => {
  const host = createHostContext()
  const inject = serviceInjector({ tools: host.ctx.tools }, () => host.ctx)
  let released = 0
  const dispose = inject(['tools'], scope => {
    scope.on('fixture/event', () => {})
    scope.effect(() => () => { released += 1 })
    scope.inject(['tools'], child => child.on('fixture/child', () => {}))
  })
  assert.equal(host.listeners.size, 2)
  await dispose()
  await dispose()
  assert.equal(host.listeners.size, 0)
  assert.equal(released, 1)
})

test('shared service injection owns asynchronous callback rejection', async () => {
  const expected = new Error('injected activation failed')
  let activations = 0
  const inject = serviceInjector({ codeRuntime: {} }, () => ({}))
  const dispose = inject(['codeRuntime'], async () => {
    activations += 1
    await Promise.resolve()
    throw expected
  })

  assert.equal(typeof dispose, 'function')
  assert.deepEqual(await inject.settle(), [expected])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await inject.settle(), [expected])
  assert.equal(activations, 1)
})

function settingsContext(scope) {
  const context = {
    settings: {
      register: () => scope,
      update: (_namespace, patch) => scope.update(patch),
      mutate: (_namespace, ops) => scope.mutate(ops),
    },
    effect(register) {
      register()
    },
  }
  context.settings.installSection = (owner, _namespace, _schema, entry, hooks) => {
    const registered = context.settings.register()
    hooks.setSource(() => registered.get())
    context.effect(() => () => {
      if (owner.fiber.state === 4 || owner.fiber.state === 5) return
      hooks.setSource(() => entry)
      hooks.onChange()
    })
    hooks.onChange()
    registered.watch(() => {
      if (owner.fiber.state === 4 || owner.fiber.state === 5) return
      hooks.onChange()
    })
  }
  return context
}

function hostContext(settings = undefined, agents = [], options = {}) {
  const host = createHostContext()
  const { listeners, cleanups, sections, contexts } = host
  const sessionServices = createFixtureSessionServices()
  const projectionDefinitions = []
  const projectionInjections = []
  const inheritedRun = async () => ({ logs: [] })
  const originalRuntime = Object.freeze(Object.assign(Object.create({ run: inheritedRun }), {
    language: options.language ?? 'typescript',
    isolation: 'worker-thread',
  }))
  const runtime = createFixtureExecutionProvider(originalRuntime, 'codeRuntime')
  const definition = { name: 'run_code', parameters: { type: 'object', properties: {
    code: { type: 'string' }, description: { type: 'string' },
  }, required: ['code', 'description'], additionalProperties: false }, output: { schema: {} } }
  const on = options.failHook === undefined
    ? host.ctx.on
    : (name, listener, registrationOptions) => {
        if (options.failHook === name) throw options.hookError ?? new Error(`hook unavailable: ${name}`)
        return host.ctx.on(name, listener, registrationOptions)
      }
  const section = value => {
    if (options.failPromptSection === true) throw new Error('prompt section unavailable')
    const dispose = host.ctx.systemPrompt.section(value)
    return () => {
      const finish = () => {
        if ((options.sectionDisposeFailures ?? 0) > 0) {
          options.sectionDisposeFailures -= 1
          throw new Error('prompt section disposal failed')
        }
        if (options.throwSectionDispose === true) throw new Error('prompt section disposal failed')
        return dispose()
      }
      options.onSectionDispose?.()
      return options.sectionDisposeGate === undefined
        ? finish()
        : Promise.resolve(options.sectionDisposeGate).then(finish)
    }
  }
  const ctx = {
    fiber: { state: 2 },
    sessionQuery: sessionServices.sessionQuery,
    agents: { list: () => agents },
    codeRuntime: runtime,
    tools: {
      get: () => definition,
      schemas: () => [],
      sdkSchemas: () => [],
      register: host.ctx.tools.register,
    },
    systemPrompt: {
      context: host.ctx.systemPrompt.context,
      section,
      async assemble(context = {}) {
        sessionServices.remember(context.agent?.session)
        const assembly = {
          sections: [...describeSections(sections, context),
            ...(options.mode === 'ptc' ? [{ name: 'tools:ptc-only', text: 'PTC mode' }] : [])],
          contexts: [...contexts],
          tools: [...(options.mode === 'ptc' ? [definition] : []), ...TEST_CORDIS_TOOL_NAMES
            .filter(name => (context.scope?.definitions ?? context.agent?.definitions)?.has(name))
            .map(name => ({ name }))],
          variables: {},
        }
        const entries = [...listeners.get('system-prompt/assemble') ?? []]
        return runHookChain(entries, [assembly, context], () => Promise.resolve(assembly))
      },
    },
    on,
    effect: host.ctx.effect,
    logger: {
      warnings: [],
      warn(message, error) { this.warnings.push([message, error]) },
    },
    get(name) {
      if (name === 'pluginPackages') return options.pluginPackages
      return sessionServices[name]
    },
    ...(settings === undefined ? {
      inject: serviceInjector({ codeRuntime: runtime }, () => ctx),
    } : {
      inject(services, callback) {
        if (services.includes('ptcRuntime')) return () => {}
        if (services.includes('codeRuntime')) {
          callback(ctx)
          return () => {}
        }
        if (services.length === 1 && services[0] === 'sessionProjections') {
          let disposed = false
          let childDisposers = []
          const unload = async () => {
            for (const dispose of childDisposers.reverse()) await dispose()
            childDisposers = []
          }
          const injection = {
            async activate() {
              await Promise.resolve()
              if (disposed) return
              const childScope = {
                sessionProjections: {
                  stateOf(session, key) {
                    const definition = projectionDefinitions.find(definition => definition.key === key)
                    if (definition === undefined) throw new Error(`projection unavailable: ${key}`)
                    let state = definition.init(session.header, 0)
                    for (const event of session.events ?? session.snapshotEvents()) state = definition.apply(state, event)
                    return state
                  },
                  register(definition) {
                    if (options.invalidProjectionDisposer === true
                      || (options.invalidDraftProjectionDisposer === true
                        && definition.key === 'ptcPlusBindingDraft')) return undefined
                    projectionDefinitions.push(definition)
                    const registration = detachedSessionContext.sessionData.register(definition)
                    let registered = true
                    let unregistering
                    const unregister = () => {
                      if (!registered) return
                      if (unregistering !== undefined) return unregistering
                      if (definition.key === 'ptcPlusBindingDraft') {
                        options.onDraftProjectionDispose?.()
                      }
                      const finish = () => {
                        if (definition.key !== 'ptcPlusBindingDraft') {
                          registration()
                          registered = false
                          const index = projectionDefinitions.indexOf(definition)
                          if (index !== -1) projectionDefinitions.splice(index, 1)
                          return
                        }
                        if ((options.draftProjectionDisposeFailures ?? 0) > 0) {
                          options.draftProjectionDisposeFailures -= 1
                          throw new Error('draft projection disposal failed')
                        }
                        registration()
                        registered = false
                        const index = projectionDefinitions.indexOf(definition)
                        if (index !== -1) projectionDefinitions.splice(index, 1)
                      }
                      const result = definition.key === 'ptcPlusBindingDraft'
                        && options.draftProjectionDisposeGate !== undefined
                        ? Promise.resolve(options.draftProjectionDisposeGate).then(finish)
                        : finish()
                      if (result === undefined || typeof result?.then !== 'function') return result
                      const operation = Promise.resolve(result)
                      unregistering = operation
                      operation.then(
                        () => { if (unregistering === operation) unregistering = undefined },
                        () => { if (unregistering === operation) unregistering = undefined },
                      )
                      return operation
                    }
                    childDisposers.push(unregister)
                    // A host may answer with a projection handle instead of a
                    // disposer; the registration is the same either way.
                    return options.projectionHandleKeys?.includes(definition.key) === true
                      ? { stateOf: () => undefined,
                          readerFor: () => () => undefined,
                          dispose: async () => { await unregister() } }
                      : unregister
                  },
                },
                effect(register) {
                  const dispose = register()
                  childDisposers.push(dispose)
                  return dispose
                },
              }
              callback(childScope)
            },
            suspend: unload,
            async reload() {
              await unload()
              await this.activate()
            },
            async dispose() {
              if (disposed) return
              disposed = true
              await unload()
              const index = projectionInjections.indexOf(injection)
              if (index !== -1) projectionInjections.splice(index, 1)
            },
          }
          projectionInjections.push(injection)
          void injection.activate()
          return injection
        }
        if (services.length === 1 && services[0] === 'ptcPlusRpc') {
          const disposers = []
          callback({ ptcPlusRpc: { register: () => () => {} }, effect(register) {
            const dispose = register()
            disposers.push(dispose)
            return dispose
          } })
          return () => { for (const dispose of disposers.reverse()) dispose() }
        }
        if (services.length === 1 && services[0] === 'tools') {
          const childDisposers = []
          callback({
            tools: ctx.tools,
            on(name, listener) {
              const dispose = ctx.on(name, listener)
              childDisposers.push(dispose)
              return dispose
            },
          })
          return async () => {
            for (const dispose of childDisposers.reverse()) await dispose()
          }
        }
        if (services[0] === 'commands') return serviceInjector({}, () => ctx)(services, callback)
        if (services[0] === 'typert') return () => {}
        assert.deepEqual(services, ['settings'])
        settings.fiber ??= { state: 2 }
        callback(settings)
      },
    }),
  }
  return {
    ctx,
    listeners,
    sections,
    contexts,
    cleanups,
    runtime,
    definition,
    projectionDefinitions,
    projectionInjections,
  }
}

function cordisAgent(disposeGate = undefined, options = {}) {
  const definitions = new Map([
    ['run_code', { name: 'run_code' }],
    ['skill', { name: 'skill' }],
  ])
  const skillCatalog = new Map()
  let pluginCalls = 0
  let skillPluginCalls = 0
  let disposeCalls = 0
  let disposeFailuresRemaining = options.disposeFailures ?? 0
  const agent = {
    id: 'settings-cordis-agent',
    definitions,
    session: { header: { cwd: process.cwd() }, events: [] },
    ctx: {
      // This fixture has no commands service; scoped injection remains pending.
      inject: serviceInjector({}, () => agent.ctx),
      tools: {
        get: name => definitions.get(name),
        register(definition) {
          definitions.set(definition.name, definition)
          return () => {
            if (definitions.get(definition.name) === definition) definitions.delete(definition.name)
          }
        },
      },
      get(name) {
        if (name === 'dynamicCordisRunner' || name === 'cordisInspect') return {}
        if (name === 'agentPresets') {
          return {
            resolve: async id => {
              assert.equal(id, 'cordis')
              return options.preset ?? { id, trust: 'system', path: CORDIS_PRESET_PATH }
            },
          }
        }
        if (name === 'skills') {
          return {
            registerProvider() { return () => {} },
            list: async ({ scope }) => {
              assert.equal(scope, agent)
              return [...skillCatalog.values()].map(({ content: _content, ...summary }) => summary)
            },
            get: async (skillName, { scope }) => {
              assert.equal(scope, agent)
              return skillCatalog.get(skillName)
            },
          }
        }
      },
      plugin(plugin, config) {
        const skillFiber = plugin.name === 'skill-filesystem'
        if (skillFiber) skillPluginCalls += 1
        else pluginCalls += 1
        const activationIndex = pluginCalls - 1
        const activationError = skillFiber
          ? options.skillActivationError
          : options.activationErrors?.[activationIndex] ?? options.activationError
        const activationGate = skillFiber
          ? options.skillActivationGate
          : options.activationGates?.[activationIndex] ?? options.activationGate
        assert.equal(plugin.name, skillFiber ? 'skill-filesystem' : 'tool-cordis')
        if (skillFiber) {
          assert.deepEqual(config, {
            providerName: 'ptc-plus-cordis',
            includeDefaultRoots: false,
            bundledSkillDir: CORDIS_SKILL_DIRECTORY,
            watch: false,
          })
        }
        let disposed = false
        const activate = () => {
          if (activationError !== undefined) throw activationError
          if (disposed || options.activate === false) return
          if (skillFiber) {
            skillCatalog.set(CORDIS_SKILL_NAME, {
              name: CORDIS_SKILL_NAME,
              provider: 'ptc-plus-cordis',
              invocation: { modelInvocable: true, userInvocable: true },
              content: '# DeepSeek Harness documentation',
            })
          } else {
            for (const name of TEST_CORDIS_TOOL_NAMES) definitions.set(name, { name })
          }
        }
        const activation = activationGate === undefined
          ? (activate(), undefined)
          : Promise.resolve(activationGate).then(activate)
        const fiber = {
          inject: skillFiber
            ? { skills: null }
            : { dynamicCordisRunner: null, cordisInspect: null },
          async dispose() {
            if (!skillFiber) disposeCalls += 1
            options.onDisposeStart?.(skillFiber)
            disposed = true
            if (options.disposeWithoutActivation !== true) {
              try {
                await activation
              } catch {}
            }
            if (disposeGate !== undefined) await disposeGate
            if (skillFiber) skillCatalog.delete(CORDIS_SKILL_NAME)
            else for (const name of TEST_CORDIS_TOOL_NAMES) definitions.delete(name)
            if (!skillFiber && (options.throwDispose === true || disposeFailuresRemaining > 0)) {
              if (disposeFailuresRemaining > 0) disposeFailuresRemaining -= 1
              throw new Error('Cordis disposal failed')
            }
          },
        }
        if (activation !== undefined) {
          fiber.then = (onFulfilled, onRejected) => activation.then(onFulfilled, onRejected)
        }
        return fiber
      },
    },
  }
  return {
    agent,
    definitions,
    skillCatalog,
    get pluginCalls() {
      return pluginCalls
    },
    get skillPluginCalls() {
      return skillPluginCalls
    },
    get disposeCalls() {
      return disposeCalls
    },
  }
}

async function openSessionWorker(host, agent, program = 'return 1') {
  const exec = { name: 'run_code', callId: 'settings-worker', agent }
  const result = await host.listeners.get('tools/execute')[0](exec, async () => {
    const raw = await host.runtime.run({ program, bindings: [] })
    return {
      isError: raw.error !== undefined,
      content: [],
      ...(raw.error === undefined ? { value: raw.value } : { error: raw.error }),
      meta: host.definition.output.presentationMeta?.({}, raw.value),
    }
  })
  for (const listener of host.listeners.get('tools/result') ?? []) await listener(exec, result)
  // Surface the runtime's own diagnostic: an isError here means the fixture
  // worker failed to start or settle, and the message is the only evidence.
  assert.equal(result.isError, false, JSON.stringify(result.error ?? result.content ?? result))
}

function bindingCommandAgent(options = {}) {
  let command
  let draftTool
  const messages = []
  let commandDisposeFailures = options.commandDisposeFailures ?? 0
  const events = []
  const agent = {
    id: 'settings-binding-agent',
    session: {
      id: 'settings-binding-session',
      header: { cwd: process.cwd() },
      events,
      append(type, data) { events.push({ type, data }) },
    },
    inject() {},
    steer(message) { messages.push(message) },
    ctx: {
      inject(services, callback) {
        const disposers = []
        const child = {}
        for (const service of services) {
          if (service === 'commands') {
            child.commands = {
              register(definition) {
                if (options.throwCommandRegister === true) {
                  throw new Error('binding command registration failed')
                }
                command = definition
                const dispose = async () => {
                  if (command === definition) command = undefined
                  if (commandDisposeFailures > 0) {
                    commandDisposeFailures -= 1
                    throw new Error('binding command disposal failed')
                  }
                }
                return dispose
              },
            }
          } else if (service === 'skills') {
            child.skills = { register: () => () => {} }
          } else if (service === 'tools') {
            child.tools = {
              register(definition) {
                draftTool = definition
                return () => { if (draftTool === definition) draftTool = undefined }
              },
            }
          }
        }
        child.effect = register => {
          const dispose = register()
          disposers.push(dispose)
          return dispose
        }
        callback(child)
        let active = true
        return {
          async dispose() {
            if (!active) return
            active = false
            for (const dispose of disposers.reverse()) await dispose()
          },
        }
      },
      effect(register) {
        const dispose = register()
        let active = true
        return async () => {
          if (!active) return
          active = false
          await dispose?.()
        }
      },
      commands: {
        register(definition) {
          if (options.throwCommandRegister === true) {
            throw new Error('binding command registration failed')
          }
          command = definition
          return async () => {
            if (command === definition) command = undefined
            if (commandDisposeFailures > 0) {
              commandDisposeFailures -= 1
              throw new Error('binding command disposal failed')
            }
          }
        },
      },
      tools: {
        register: () => () => {},
        presentAs: () => () => {},
      },
    },
  }
  return {
    agent,
    events,
    messages,
    get command() { return command },
    get draftTool() { return draftTool },
  }
}

async function assemblePtc(host, agent, signal) {
  const assembly = {
    sections: [{ name: 'tools:ptc-only', text: 'PTC mode' }],
    contexts: [...host.contexts],
    tools: [{
      name: 'run_code',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          description: { type: 'string' },
        },
      },
    }],
    variables: {},
  }
  const entries = host.listeners.get('system-prompt/assemble')
  const context = { agent, scope: agent, signal }
  return runHookChain(entries, [assembly, context], () => Promise.resolve(assembly))
}

test('settings kill switch leaves no runtime side effects when disabled', async () => {
  const scope = settingsScope({ enabled: false })
  const {
    ctx,
    listeners,
    sections,
    cleanups,
    runtime,
    projectionDefinitions,
    projectionInjections,
  } = hostContext(settingsContext(scope))
  apply(ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(projectionDefinitions.map(definition => definition.key), ['ptcPlusSessionLog'])
  assert.equal(projectionDefinitions[0].wire, undefined)
  assert.equal(projectionInjections.length, 1)
  assert.equal(executionInstalled(runtime), false)
  assert.deepEqual([...listeners.keys()].sort(), ['agent/disposed', 'agent/pre-step', 'system-prompt/assemble'])
  assert.equal(sections.length, 0)
  for (const cleanup of cleanups.reverse()) await cleanup()
})

test('plugin disable clears committed declarations and re-enable reconciles current facts', async t => {
  const scope = settingsScope({ enabled: true })
  const host = hostContext(settingsContext(scope), [], { mode: 'ptc' })
  apply(host.ctx)
  t.after(async () => { for (const cleanup of host.cleanups.reverse()) await cleanup() })
  const agent = bindingCommandAgent().agent
  agent.session = Session.create('settings-message-lifecycle')
  const append = message => agent.session.append('user/message', message, { surfaceOp: 'append' })
  append(runtimeStateMessage([{ name: 'tools:ptc-plus-user-bindings', text: 'Earlier activated helper.' }]))
  const plans = []
  async function step() {
    const signal = new AbortController().signal
    if (scope.get().enabled) await assemblePtc(host, agent, signal)
    else await host.ctx.systemPrompt.assemble({ agent, signal })
    const entries = [...host.listeners.get('agent/pre-step') ?? []]
    const dispatch = index => entries[index] === undefined
      ? Promise.resolve({ kind: 'enter', messages: [] })
      : entries[index]({ agent, signal }, () => dispatch(index + 1))
    const { messages } = await dispatch(0)
    messages.forEach(append)
    return messages.flatMap(message => {
      const runtime = readRuntimeMessage(message)
      if (runtime) return [runtime]
      const capability = readCapabilityContextMessage(message, agent.session.id, agent.session.snapshotEvents())
      assert.equal(capability?.form, 'capability-plan', 'Every extra message must be a valid frozen capability plan.')
      plans.push(capability)
      return []
    })
  }
  scope.set({ enabled: false })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(executionInstalled(host.runtime), false)
  assert.deepEqual(await step(), [{ form: 'snapshot', sections: [] }])
  assert.deepEqual(await step(), [])
  scope.set({ enabled: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(executionInstalled(host.runtime), true)
  assert.deepEqual(await step(), [])
  assert.equal(plans.length, 1)
  assert.equal(plans[0].settings.contextEnabled, true)
  assert.equal(plans[0].enabled, false)
  agent.session.append('turn/start', {})
  agent.session.append('tool/call', { callId: 'rewrite', name: 'run_code', arguments: '{"code":"export const value = 1"}' })
  agent.session.append('tool/result', { message: { source: { callId: 'rewrite' } }, meta: {
    dshPtcPlusRewrites: [{ kind: 'export', description: 'export modifier removed' }],
  } }, { surfaceOp: 'append' })
  const current = await step()
  assert.equal(current.length, 1)
  assert.deepEqual(current[0].sections.map(section => section.name), ['tools:ptc-plus-rewrite-info'])
  assert.deepEqual(await step(), [])
  scope.set({ enabled: false })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await step(), [{ form: 'snapshot', sections: [] }])
})

test('degrades an incompatible session projection and releases its callable injection', async () => {
  const scope = settingsScope({ enabled: true })
  const host = hostContext(
    settingsContext(scope),
    [],
    { invalidProjectionDisposer: true },
  )
  const injectService = host.ctx.inject.bind(host.ctx)
  host.ctx.inject = (services, callback) => {
    const injection = injectService(services, callback)
    return services.length === 1 && services[0] === 'sessionProjections'
      ? () => injection.dispose()
      : injection
  }
  assert.doesNotThrow(() => apply(host.ctx))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, true)
  assert.equal(executionInstalled(host.runtime), true)
  assert.ok(host.listeners.has('tools/execute'))
  assert.ok(host.sections.some(section => section.name === 'tools:ptc-plus-repl'))
  assert.deepEqual(host.projectionDefinitions, [])
  assert.equal(host.projectionInjections.length, 2)
  assert.match(
    String(host.ctx.logger.warnings[0]?.[1]?.message),
    /sessionProjections\.register returned neither a disposer nor a handle/,
  )
  for (const cleanup of host.cleanups.reverse()) await cleanup()
  assert.equal(executionInstalled(host.runtime), false)
  assert.deepEqual(host.projectionInjections, [])
})

test('accepts a host projection handle in place of a disposer', async () => {
  const scope = settingsScope({ enabled: true, userBindingsEnabled: true })
  const host = hostContext(settingsContext(scope), [], {
    projectionHandleKeys: ['ptcPlusBindingDraft', 'ptcPlusRepl'],
  })
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))
  // The handle carries the release, so the projection must be registered and
  // released exactly like a disposer-returning host.
  assert.deepEqual(host.ctx.logger.warnings, [], 'a handle is a usable registration')
  assert.deepEqual(host.projectionDefinitions.map(definition => definition.key).sort(), [
    'ptcPlusBindingDraft',
    'ptcPlusRepl',
    'ptcPlusSessionLog',
  ])
  for (const cleanup of host.cleanups.reverse()) await cleanup()
  assert.deepEqual(host.projectionDefinitions, [])
})

test('a failed projection disposal still hands the session runtime back', async () => {
  // The model-visible handback states a fact about execution, so it must not
  // ride on whether every projection unregistered: the caller that retries the
  // disposal reports the failure, and the handback still happens.
  const scope = settingsScope({ enabled: true, userBindingsEnabled: true })
  const host = hostContext(settingsContext(scope), [], { draftProjectionDisposeFailures: 1 })
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))
  const sessions = host.ctx.get('sessions')
  const list = sessions.list
  let handedBack = 0
  sessions.list = () => { handedBack += 1; return list() }
  const failures = []
  for (const cleanup of host.cleanups.reverse()) {
    try { await cleanup() } catch (error) { failures.push(error) }
  }
  assert.equal(handedBack, 1, 'the handback ran despite the failed disposal')
  assert.equal(failures.some(error => errorMessages(error).some(message => /projection disposal failed/.test(message))), true,
    'the disposal failure is still reported')
})

test('binds the session binding command to live draft projection availability', async () => {
  const unavailableAgent = bindingCommandAgent()
  const unavailable = hostContext(
    settingsContext(settingsScope({ enabled: true, userBindingsEnabled: true })),
    [unavailableAgent.agent],
    { invalidDraftProjectionDisposer: true },
  )
  apply(unavailable.ctx)
  await new Promise(resolve => setImmediate(resolve))
  await assemblePtc(unavailable, unavailableAgent.agent)
  assert.deepEqual(
    unavailable.projectionDefinitions.map(definition => definition.key),
    ['ptcPlusSessionLog', 'ptcPlusRepl'],
  )
  assert.equal(unavailableAgent.command, undefined)
  assert.equal(executionInstalled(unavailable.runtime), true)
  assert.ok(unavailable.listeners.has('tools/execute'))
  for (const cleanup of unavailable.cleanups.reverse()) await cleanup()

  const availableAgent = bindingCommandAgent()
  const available = hostContext(
    settingsContext(settingsScope({ enabled: true })),
    [availableAgent.agent],
  )
  apply(available.ctx)
  await new Promise(resolve => setImmediate(resolve))
  await assemblePtc(available, availableAgent.agent)
  assert.equal(availableAgent.command?.name, 'binding')
  assert.deepEqual(
    available.projectionDefinitions.map(definition => definition.key),
    ['ptcPlusSessionLog', 'ptcPlusRepl', 'ptcPlusBindingDraft'],
  )

  await available.projectionInjections[1].suspend()
  assert.equal(availableAgent.command, undefined)
  assert.deepEqual(available.projectionDefinitions.map(definition => definition.key), ['ptcPlusSessionLog'])
  assert.equal(executionInstalled(available.runtime), true)
  assert.ok(available.listeners.has('tools/execute'))

  await available.projectionInjections[1].activate()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(availableAgent.command?.name, 'binding')
  assert.deepEqual(
    available.projectionDefinitions.map(definition => definition.key),
    ['ptcPlusSessionLog', 'ptcPlusRepl', 'ptcPlusBindingDraft'],
  )
  for (const cleanup of available.cleanups.reverse()) await cleanup()
})

test('invalidates a draft during Agent cleanup without appending presentation events', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'ptc-plus-settings-bindings-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })
  const binding = bindingCommandAgent()
  const host = hostContext(
    settingsContext(settingsScope({ enabled: true, userBindingsEnabled: true })),
    [binding.agent],
  )
  apply(host.ctx)
  t.after(async () => {
    for (const cleanup of host.cleanups.reverse()) await cleanup()
  })
  await new Promise(resolve => setImmediate(resolve))
  await assemblePtc(host, binding.agent)
  const commandResult = binding.command.handler({
    agent: binding.agent,
    rawInput: 'new integration reset helper',
    signal: new AbortController().signal,
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await commandResult).kind, 'success')
  const requestId = JSON.parse(/requestId: ("[^"\n]+")/.exec(binding.messages.at(-1).content[0].text)[1])
  await openSessionWorker(host, binding.agent, `return code.submitBindingDraft(${JSON.stringify({ requestId, entry: {
    id: 'integration-reset',
    name: 'integrationReset',
    scope: 'namespace',
    purpose: '',
    source: 'export const value = 1',
  } })})`)

  for (const listener of [...host.listeners.get('agent/disposed') ?? []]) {
    await listener({ agent: binding.agent })
  }
  assert.deepEqual(binding.events, [])
})

test('contains binding command registration and projection cleanup failures', async () => {
  const registrationOptions = { invalidDraftProjectionDisposer: true }
  const registrationAgent = bindingCommandAgent({ throwCommandRegister: true })
  const registrationHost = hostContext(
    settingsContext(settingsScope({ enabled: true, userBindingsEnabled: true })),
    [registrationAgent.agent],
    registrationOptions,
  )
  apply(registrationHost.ctx)
  await new Promise(resolve => setImmediate(resolve))
  await assemblePtc(registrationHost, registrationAgent.agent)
  registrationOptions.invalidDraftProjectionDisposer = false
  await registrationHost.projectionInjections[1].reload()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(registrationAgent.command, undefined)
  assert.deepEqual(
    registrationHost.projectionDefinitions.map(definition => definition.key),
    ['ptcPlusSessionLog', 'ptcPlusRepl'],
  )
  assert.ok(registrationHost.ctx.logger.warnings.some(([message, error]) => (
    message === 'ptc-plus: binding draft projection unavailable'
      && error?.message === 'binding command registration failed'
  )))
  for (const cleanup of registrationHost.cleanups.reverse()) await cleanup()

  const cleanupAgent = bindingCommandAgent({ commandDisposeFailures: 1 })
  const cleanupHost = hostContext(
    settingsContext(settingsScope({ enabled: true, userBindingsEnabled: true })),
    [cleanupAgent.agent],
  )
  apply(cleanupHost.ctx)
  await new Promise(resolve => setImmediate(resolve))
  await assemblePtc(cleanupHost, cleanupAgent.agent)
  await assert.rejects(
    cleanupHost.projectionInjections[1].suspend(),
    error => error instanceof AggregateError
      && error.message === 'ptc-plus: binding draft projection cleanup failed'
      && error.errors.some(cause => (
        cause instanceof AggregateError
          && cause.message === 'Global User Bindings command projection cleanup failed'
      )),
  )
  assert.equal(cleanupAgent.command, undefined)
  assert.equal(executionInstalled(cleanupHost.runtime), true)
  for (const cleanup of cleanupHost.cleanups.reverse()) await cleanup()
})

test('retries draft projection unregister before reloading its injected service', async () => {
  let draftDisposals = 0
  const options = {
    draftProjectionDisposeFailures: 1,
    onDraftProjectionDispose: () => { draftDisposals += 1 },
  }
  const scope = settingsScope({ enabled: true, userBindingsEnabled: true })
  const host = hostContext(
    settingsContext(scope),
    [],
    options,
  )
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(host.projectionDefinitions.map(definition => definition.key).sort(), [
    'ptcPlusBindingDraft',
    'ptcPlusRepl',
    'ptcPlusSessionLog',
  ])

  await assert.rejects(
    host.projectionInjections[1].suspend(),
    error => error instanceof AggregateError
      && error.errors.some(cause => cause.message === 'draft projection disposal failed'),
  )
  assert.equal(draftDisposals, 1)
  assert.equal(host.projectionDefinitions.some(definition => definition.key === 'ptcPlusBindingDraft'), true)

  await host.projectionInjections[1].suspend()
  assert.equal(draftDisposals, 2)
  assert.deepEqual(host.projectionDefinitions.map(definition => definition.key), ['ptcPlusSessionLog'])
  await host.projectionInjections[1].reload()
  assert.deepEqual(host.projectionDefinitions.map(definition => definition.key).sort(), [
    'ptcPlusBindingDraft',
    'ptcPlusRepl',
    'ptcPlusSessionLog',
  ])

  const gate = Promise.withResolvers()
  options.draftProjectionDisposeGate = gate.promise
  scope.set({ ...scope.get(), enabled: false })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(draftDisposals, 3)
  gate.resolve()
  for (let index = 0; index < 4; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(host.projectionDefinitions.map(definition => definition.key), ['ptcPlusSessionLog'])
  options.draftProjectionDisposeGate = undefined
  scope.set({ ...scope.get(), enabled: true })
  for (let index = 0; index < 4; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(host.projectionDefinitions.map(definition => definition.key).sort(), [
    'ptcPlusBindingDraft',
    'ptcPlusRepl',
    'ptcPlusSessionLog',
  ])

  for (const cleanup of host.cleanups.reverse()) {
    try { await cleanup() } catch {}
  }
})

test('handles projection registration through the real asynchronous Cordis inject fiber', async (t) => {
  const cordis = new CordisContext()
  t.after(() => cordis.fiber.dispose())
  let registerCalls = 0
  const removeProjectionService = cordis.provide('sessionProjections', {
    register() {
      registerCalls += 1
      return undefined
    },
  })
  t.after(removeProjectionService)
  const host = hostContext()
  // Only the projection injection needs the real Cordis fiber; the execution
  // seam belongs to this mock host, which registers it as a plain service.
  const mockInject = host.ctx.inject
  host.ctx.inject = (names, callback) => (names[0] === 'sessionProjections'
    ? cordis.inject(names, callback)
    : mockInject(names, callback))

  const activation = apply(host.ctx)
  assert.equal(registerCalls, 0)
  assert.equal(executionInstalled(host.runtime), true)
  await activation
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(registerCalls, 3)
  assert.equal(executionInstalled(host.runtime), true)
  assert.ok(host.listeners.has('tools/execute'))
  assert.match(
    String(host.ctx.logger.warnings[0]?.[1]?.message),
    /sessionProjections\.register returned neither a disposer nor a handle/,
  )

  for (const cleanup of host.cleanups.reverse()) await cleanup()
  assert.equal(executionInstalled(host.runtime), false)
})

test('disabled settings can load on hosts without a TypeScript runtime', async () => {
  const scope = settingsScope({ enabled: false })
  const { ctx, listeners, sections, cleanups, runtime } = hostContext(
    settingsContext(scope),
    [],
    { language: 'python' },
  )

  assert.doesNotThrow(() => apply(ctx))
  assert.equal(executionInstalled(runtime), false)
  assert.deepEqual([...listeners.keys()].sort(), ['agent/disposed', 'agent/pre-step', 'system-prompt/assemble'])
  assert.equal(sections.length, 0)

  scope.set({ ...scope.get(), enabled: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, false)
  assert.equal(executionInstalled(runtime), false)
  assert.equal(ctx.logger.warnings.length > 0, true)

  for (const cleanup of cleanups.reverse()) await cleanup()
})

test('settings kill switch installs and removes the runtime live', async () => {
  const scope = settingsScope({
    enabled: true,
    durableReplay: false,
    autoRewriteImports: true,
    autoStripExports: true,
    autoSplitRedeclarations: true,
    looseTopLevelRedeclarations: true,
    canonicalizeToolCalls: true,
    tipsEnabled: true,
    tipCooldownMessages: 3,
    tipEscalationFailures: 2,
  })
  const {
    ctx,
    listeners,
    sections,
    cleanups,
    runtime,
    projectionDefinitions,
    projectionInjections,
  } = hostContext(settingsContext(scope))
  apply(ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(projectionDefinitions.map(definition => definition.key), ['ptcPlusSessionLog', 'ptcPlusRepl', 'ptcPlusBindingDraft'])
  assert.equal(projectionInjections.length, 2)
  await projectionInjections[1].reload()
  assert.deepEqual(projectionDefinitions.map(definition => definition.key), ['ptcPlusSessionLog', 'ptcPlusRepl', 'ptcPlusBindingDraft'])
  assert.equal(projectionInjections.length, 2)
  assert.equal(executionInstalled(runtime), true)
  assert.ok(listeners.has('tools/execute'))
  assert.ok(sections.some(section => section.name === 'tools:ptc-plus-repl'))

  scope.set({ ...scope.get(), userBindingsEnabled: false })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(projectionDefinitions.map(definition => definition.key), ['ptcPlusSessionLog', 'ptcPlusRepl'])
  scope.set({ ...scope.get(), userBindingsEnabled: true })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(projectionDefinitions.map(definition => definition.key), [
    'ptcPlusSessionLog', 'ptcPlusRepl', 'ptcPlusBindingDraft',
  ])
  scope.set({ ...scope.get(), userBindingsEnabled: false })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(projectionDefinitions.map(definition => definition.key), ['ptcPlusSessionLog', 'ptcPlusRepl'])

  scope.set({ ...scope.get(), enabled: false })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(executionInstalled(runtime), false)
  assert.deepEqual([...listeners.keys()].sort(), ['agent/disposed', 'agent/pre-step', 'system-prompt/assemble'])
  assert.equal(sections.length, 0)
  assert.deepEqual(projectionDefinitions.map(definition => definition.key), ['ptcPlusSessionLog'])
  assert.equal(projectionInjections.length, 1)

  scope.set({ ...scope.get(), enabled: true })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(executionInstalled(runtime), true)
  assert.ok(listeners.has('tools/execute'))
  assert.deepEqual(projectionDefinitions.map(definition => definition.key), ['ptcPlusSessionLog', 'ptcPlusRepl'])
  assert.equal(projectionInjections.length, 2)

  for (const cleanup of cleanups.reverse()) await cleanup()
  assert.equal(executionInstalled(runtime), false)
  assert.deepEqual(projectionDefinitions, [])
  assert.deepEqual(projectionInjections, [])
})

test('late settings mount reconciles and detaches against composition config', async () => {
  const { ctx, listeners, sections, cleanups, runtime } = hostContext()
  let injectSettings
  const mockInject = ctx.inject
  ctx.inject = (services, callback) => {
    if (services.length !== 1 || services[0] !== 'settings') return mockInject(services, callback)
    injectSettings = callback
  }
  apply(ctx)
  assert.equal(executionInstalled(runtime), true)

  const scope = settingsScope({ enabled: false })
  let detach
  const settings = settingsContext(scope)
  settings.fiber = { state: 2 }
  settings.effect = (register) => { detach = register() }
  injectSettings(settings)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(executionInstalled(runtime), false)
  assert.deepEqual([...listeners.keys()].sort(), ['agent/disposed', 'agent/pre-step', 'system-prompt/assemble'])
  assert.equal(sections.length, 0)

  detach()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(executionInstalled(runtime), true)
  for (const cleanup of cleanups.reverse()) await cleanup()
})

test('Host schema and settings hydration preserve omitted new policy during migration', async () => {
  const cases = [
    [{}, 'stateful-v1'],
    [{ looseTopLevelRedeclarations: false }, 'legacy-v1'],
    [{ autoRewriteImports: false }, 'legacy-v1'],
    [{ looseTopLevelRedeclarations: false, looseTopLevelFunctionClassRedeclarations: false,
      autoSplitRedeclarations: false }, 'protected-v1'],
    [{ autoRewriteImports: false, bindingUpdates: 'stateful' }, 'stateful-v1'],
  ]
  for (const [raw, expected] of cases) {
    const validated = await Config['~standard'].validate(raw)
    assert.equal(validated.issues, undefined)
    // Volatile schema fields always materialize; omission is carried by an
    // undefined live value and must retain the legacy migration semantics.
    assert.equal(executionPolicies(resolveConfig(validated.value)).languageSemantics, expected)
    const scope = settingsScope(validated.value)
    const { ctx, sections, cleanups } = hostContext(settingsContext(scope))
    try {
      await apply(ctx, (await Config['~standard'].validate({})).value)
      const text = describeSections(sections).map(section => section.text).join('\n')
      if (expected === 'protected-v1') assert.match(text, /protect|read.only/i)
      if (raw.autoRewriteImports === false && expected === 'legacy-v1') assert.doesNotMatch(text, /Static import\/export syntax is always available/)
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  }
})

test('late settings hydration applies persisted non-enabled configuration', async () => {
  const { agent, definitions } = cordisAgent()
  const { ctx, cleanups } = hostContext(undefined, [agent])
  let injectSettings
  const mockInject = ctx.inject
  ctx.inject = (services, callback) => {
    if (services.length !== 1 || services[0] !== 'settings') return mockInject(services, callback)
    injectSettings = callback
  }
  apply(ctx)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => definitions.has(name)), false)

  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const settings = settingsContext(scope)
  settings.fiber = { state: 2 }
  settings.effect = register => register()
  injectSettings(settings)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => definitions.has(name)), true)
  for (const cleanup of cleanups.reverse()) await cleanup()
})

test('startup settings mount Cordis tools before the first PTC request', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const { agent, definitions, skillCatalog } = cordisAgent(undefined, { preset: { id: 'cordis' } })
  const pluginPackages = {
    packageOf(name) {
      return name === '@deepseek-ai/dsh-agent-preset'
        ? { name, dir: dirname(CORDIS_PRESET_PATH) }
        : undefined
    },
  }
  const { ctx, cleanups } = hostContext(settingsContext(scope), [agent], { pluginPackages })
  ctx.tools.schemas = viewingScope => viewingScope === agent ? [...definitions.values()] : []
  try {
    await apply(ctx)
    const assembly = await ctx.systemPrompt.assemble({ scope: agent })
    assert.deepEqual(assembly.tools.map(tool => tool.name), TEST_CORDIS_TOOL_NAMES)
    assert.deepEqual(TEST_CORDIS_TOOL_NAMES.filter(name => definitions.has(name)), TEST_CORDIS_TOOL_NAMES)
    assert.equal(skillCatalog.has(CORDIS_SKILL_NAME), true)

    const guidance = request => request.sections.find(section => section.name === 'tools:ptc-plus-repl').text
    const scoped = guidance(assembly)
    assert.match(scoped, /Keep large Cordis plugin source in a binding before the tool call/)
    assert.match(scoped, /can be reused after an error/)
    assert.match(scoped, /repeat the call only when its retry rules and current results establish that it is safe/)
    assert.doesNotMatch(guidance(await ctx.systemPrompt.assemble()), /Cordis plugin source|Cordis parse/)
    ctx.tools.schemas = () => [{ name: 'cordis_inspect' }]
    assert.doesNotMatch(guidance(await ctx.systemPrompt.assemble({ scope: agent })), /Cordis plugin source/)
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => definitions.has(name)), false)
  assert.equal(skillCatalog.has(CORDIS_SKILL_NAME), false)
})

test('propagates asynchronous composition activation failure without settings', async () => {
  const cordis = cordisAgent(undefined, {
    activationError: new Error('Cordis activation failed without settings'),
  })
  const host = hostContext(undefined, [cordis.agent])

  await assert.rejects(
    apply(host.ctx, { cordisToolsEnabled: true }),
    /Cordis activation failed without settings/,
  )

  assert.equal(executionInstalled(host.runtime), false)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('keeps disabled REPL guidance byte-stable without Cordis recovery text', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: false })
  const host = hostContext(settingsContext(scope))
  apply(host.ctx)
  const guidance = host.sections.find(section => section.name === 'tools:ptc-plus-repl')?.text({})
  assert.equal(guidance.endsWith(' '), false)
  assert.doesNotMatch(guidance, /Cordis plugin source|Cordis parse/)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('asynchronous initial Cordis failure rolls back the enabled setting', async () => {
  let releaseActivation
  const activationGate = new Promise(resolve => { releaseActivation = resolve })
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const { agent, definitions } = cordisAgent(undefined, {
    activationError: new Error('Cordis activation failed'),
    activationGate,
  })
  const host = hostContext(settingsContext(scope), [agent])
  apply(host.ctx)

  assert.equal(scope.get().enabled, true)
  releaseActivation()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(scope.get().enabled, false)
  assert.equal(executionInstalled(host.runtime), false)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => definitions.has(name)), false)
  assert.equal(host.ctx.logger.warnings.length > 0, true)
  // The rollback writes back only settings the record holds. This configuration never
  // saved a capability policy, so writing the synthesized document back would make the
  // next resolution report it as saved and the saved column would state its bottom layer.
  assert.equal(scope.patches.some(patch => Object.hasOwn(patch, 'capabilityPolicy')), false)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('does not let a stale initial Cordis failure disable newer settings', async () => {
  let releaseActivation
  const activationGate = new Promise(resolve => { releaseActivation = resolve })
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, {
    activationError: new Error('Cordis activation failed'),
    activationGate,
  })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))

  scope.set({ enabled: true, cordisToolsEnabled: false })
  releaseActivation()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(scope.get(), { enabled: true, cordisToolsEnabled: false })
  assert.equal(executionInstalled(host.runtime), true)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  assert.equal(host.ctx.logger.warnings.length, 0)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('failed activation rolls back every mount created before the failing hook', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent()
  const { ctx, cleanups } = hostContext(settingsContext(scope), [cordis.agent], {
    failPromptSection: true,
  })
  apply(ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, false)
  // Concurrent rollback cancels the not-yet-started asynchronous owner before
  // it can install a plugin.
  assert.equal(cordis.pluginCalls, 0)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  assert.equal(executionInstalled(ctx.codeRuntime), false)
  assert.equal(ctx.logger.warnings.length > 0, true)

  for (const cleanup of cleanups.reverse()) await cleanup()
})

test('live enable failure is persisted as disabled and can recover after the host is restored', async () => {
  const scope = settingsScope({ enabled: false, cordisToolsEnabled: false })
  const host = hostContext(settingsContext(scope), [], { failPromptSection: true })
  apply(host.ctx)

  scope.set({ ...scope.get(), enabled: true })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, false)
  assert.equal(executionInstalled(host.runtime), false)
  assert.equal(host.ctx.logger.warnings.length > 0, true)

  host.ctx.systemPrompt.section = value => {
    host.sections.push(value)
    return () => host.sections.splice(host.sections.indexOf(value), 1)
  }
  scope.set({ ...scope.get(), enabled: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, true)
  assert.equal(executionInstalled(host.runtime), true)

  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('serializes a newer activation behind failed-install cleanup', async () => {
  let releaseTeardown
  const teardown = new Promise(resolve => { releaseTeardown = resolve })
  const scope = settingsScope({ enabled: false, cordisToolsEnabled: true })
  const options = { failHook: 'tools/execute', sectionDisposeGate: teardown }
  const cordis = cordisAgent()
  const host = hostContext(settingsContext(scope), [cordis.agent], options)
  apply(host.ctx)

  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  options.failHook = undefined
  scope.set({ enabled: true, cordisToolsEnabled: true, tipsEnabled: false })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(cordis.pluginCalls, 0)
  assert.equal(executionInstalled(host.runtime), false)

  releaseTeardown()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cordis.pluginCalls, 1)
  assert.equal(scope.get().enabled, true)
  assert.equal(executionInstalled(host.runtime), true)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('serializes a newer activation behind rejected-readiness cleanup', async () => {
  let releaseActivation
  const activationGate = new Promise(resolve => { releaseActivation = resolve })
  let releaseCleanup
  const sectionDisposeGate = new Promise(resolve => { releaseCleanup = resolve })
  let cleanupStarted
  const cleanupStart = new Promise(resolve => { cleanupStarted = resolve })
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, {
    activationError: new Error('Cordis activation failed'),
    activationGate,
  })
  const host = hostContext(settingsContext(scope), [cordis.agent], {
    sectionDisposeGate,
    onSectionDispose: cleanupStarted,
  })
  apply(host.ctx)

  releaseActivation()
  await cleanupStart
  scope.set({ enabled: true, cordisToolsEnabled: false })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(host.sections.length, 1)
  assert.equal(cordis.pluginCalls, 1)

  releaseCleanup()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, true)
  assert.equal(scope.get().cordisToolsEnabled, false)
  assert.equal(executionInstalled(host.runtime), true)
  assert.equal(host.sections.length, 1)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('surfaces a settings rollback failure after activation cleanup', async () => {
  const scope = settingsScope({ enabled: false, cordisToolsEnabled: false })
  scope.update = async () => { throw new Error('settings offline') }
  const host = hostContext(settingsContext(scope), [], {
    failHook: 'llm/stream',
    throwSectionDispose: true,
  })
  apply(host.ctx)
  scope.set({ ...scope.get(), enabled: true })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, true)
  assert.equal(host.ctx.logger.warnings.length >= 2, true)
  for (const cleanup of host.cleanups.reverse()) {
    try { await cleanup() } catch {}
  }
})

test('retries a synchronously failed installation before publishing its replacement', async () => {
  let sectionDisposals = 0
  const options = {
    failHook: 'llm/stream',
    hookError: Object.freeze(new Error('hook unavailable: llm/stream')),
    sectionDisposeFailures: 2,
    onSectionDispose: () => { sectionDisposals += 1 },
  }
  const scope = settingsScope({ enabled: false, cordisToolsEnabled: false })
  const host = hostContext(settingsContext(scope), [], options)
  apply(host.ctx)

  scope.set({ enabled: true, cordisToolsEnabled: false })
  for (let index = 0; index < 5; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, false)
  assert.equal(sectionDisposals, 2)
  assert.equal(host.sections.length, 1)
  assert.equal(executionInstalled(host.runtime), false)

  options.failHook = undefined
  scope.set({ enabled: true, cordisToolsEnabled: false })
  for (let index = 0; index < 5; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(sectionDisposals, 3)
  assert.equal(host.sections.length, 1)
  assert.equal(executionInstalled(host.runtime), true)

  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('preserves cleanup ownership when installation throws a primitive', async () => {
  const scope = settingsScope({ enabled: false, cordisToolsEnabled: false })
  const host = hostContext(settingsContext(scope), [], {
    failHook: 'llm/stream',
    hookError: 'primitive hook failure',
  })
  apply(host.ctx)

  scope.set({ enabled: true, cordisToolsEnabled: false })
  for (let index = 0; index < 3; index += 1) await new Promise(resolve => setImmediate(resolve))

  assert.equal(scope.get().enabled, false)
  assert.equal(host.sections.length, 0)
  assert.equal(executionInstalled(host.runtime), false)
  assert.equal(host.ctx.logger.warnings.some(([, error]) => (
    error?.message === 'primitive hook failure' && error?.cause === 'primitive hook failure'
  )), true)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('continues rollback after one owner disposer rejects', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, { throwDispose: true })
  const host = hostContext(settingsContext(scope), [cordis.agent], {
    failHook: 'tools/execute',
    throwSectionDispose: true,
  })
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, false)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  for (const cleanup of host.cleanups.reverse()) {
    try { await cleanup() } catch {}
  }
})

test('contains rejecting owner disposal during a live disable', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, { throwDispose: true })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  const unhandled = []
  const onUnhandled = error => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  try {
    apply(host.ctx)
    await new Promise(resolve => setImmediate(resolve))
    scope.set({ enabled: false, cordisToolsEnabled: true })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(executionInstalled(host.runtime), false)
    assert.equal(unhandled.length, 0)
    assert.equal(host.ctx.logger.warnings.length > 0, true)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    for (const cleanup of host.cleanups.reverse()) {
      try { await cleanup() } catch {}
    }
  }
})

test('retries a failed runtime owner before settings re-enable creates a replacement', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, { disposeFailures: 1 })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cordis.pluginCalls, 1)

  scope.set({ enabled: false, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cordis.disposeCalls, 1)
  assert.equal(executionInstalled(host.runtime), false)

  scope.set({ enabled: true, cordisToolsEnabled: true })
  for (let index = 0; index < 5; index += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(cordis.disposeCalls, 2, JSON.stringify({
    scope: scope.get(),
    warnings: host.ctx.logger.warnings.map(([, error]) => errorMessages(error)),
  }))
  assert.equal(cordis.pluginCalls, 2)
  assert.equal(executionInstalled(host.runtime), true)

  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('starts independent top-level owner cleanup before awaiting either one', async () => {
  const sectionGate = Promise.withResolvers()
  const cordisGate = Promise.withResolvers()
  const sectionStarted = Promise.withResolvers()
  const cordisStarted = Promise.withResolvers()
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(cordisGate.promise, {
    onDisposeStart(skillFiber) {
      if (!skillFiber) cordisStarted.resolve()
    },
  })
  const host = hostContext(settingsContext(scope), [cordis.agent], {
    sectionDisposeGate: sectionGate.promise,
    onSectionDispose: () => sectionStarted.resolve(),
  })
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))

  scope.set({ enabled: false, cordisToolsEnabled: true })
  await Promise.all([sectionStarted.promise, cordisStarted.promise])
  assert.equal(executionInstalled(host.runtime), false)

  sectionGate.resolve()
  cordisGate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('Cordis setting applies immediately across live kill-switch toggles', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: false })
  const { agent, definitions } = cordisAgent()
  const { ctx, cleanups } = hostContext(settingsContext(scope), [agent])
  apply(ctx)

  scope.set({ enabled: true, cordisToolsEnabled: true })
  scope.set({ enabled: false, cordisToolsEnabled: true })
  await new Promise(resolve => setTimeout(resolve, 0))
  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => definitions.has(name)), true)

  for (const cleanup of cleanups.reverse()) await cleanup()
})

test('reconfigures Cordis immediately while the runtime stays enabled', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const { agent, definitions } = cordisAgent()
  const { ctx, cleanups } = hostContext(settingsContext(scope), [agent])
  apply(ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => definitions.has(name)), true)

  scope.set({ enabled: true, cordisToolsEnabled: false })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => definitions.has(name)), false)

  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => definitions.has(name)), true)
  for (const cleanup of cleanups.reverse()) await cleanup()
})

test('keeps Cordis and settings atomic when an active worker rejects reconfiguration', async () => {
  for (const initiallyEnabled of [false, true]) {
    const scope = settingsScope({
      enabled: true,
      cordisToolsEnabled: initiallyEnabled,
      maxOldGenerationSizeMb: 64,
    })
    const cordis = cordisAgent()
    const host = hostContext(settingsContext(scope), [cordis.agent])
    apply(host.ctx)
    await openSessionWorker(host, cordis.agent)

    scope.set({
      ...scope.get(),
      cordisToolsEnabled: !initiallyEnabled,
      maxOldGenerationSizeMb: 128,
    })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(scope.get().cordisToolsEnabled, initiallyEnabled)
    assert.equal(scope.get().maxOldGenerationSizeMb, 64)
    assert.equal(
      TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)),
      initiallyEnabled,
    )
    assert.equal(cordis.pluginCalls, initiallyEnabled ? 1 : 0)
    assert.equal(host.ctx.logger.warnings.length > 0, true)
    for (const cleanup of host.cleanups.reverse()) await cleanup()
  }
})

test('rolls back a failed live Cordis reconfiguration', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: false })
  const agent = cordisAgent(undefined, { activationError: new Error('Cordis activation failed') })
  const host = hostContext(settingsContext(scope), [agent.agent])
  apply(host.ctx)
  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().cordisToolsEnabled, false)
  assert.equal(executionInstalled(host.runtime), true)
  assert.equal(host.ctx.logger.warnings.length > 0, true)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('a rollback removes a synthesized policy through the settings unset op', async () => {
  // §8.7: a policy this process synthesized is not a record the document holds, so the rollback
  // removes it with the service's own `unset` instead of writing it back as a value.
  const scope = settingsScope({ enabled: true, capabilityManagementEnabled: true,
    capabilityRecoveryEnabled: true, modelPreviewEnabled: true })
  const agent = cordisAgent(undefined, { activationError: new Error('Cordis activation failed') })
  const host = hostContext(settingsContext(scope), [agent.agent])
  apply(host.ctx)
  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, true)
  assert.deepEqual(scope.mutateOps, [{ op: 'unset', path: ['capabilityPolicy'] }])
  assert.equal(Object.hasOwn(scope.get(), 'capabilityPolicy'), false)
  assert.equal(host.ctx.logger.warnings.every(warning => !/roll back/.test(warning)), true)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('a rollback keeps a policy the committed record had saved', async () => {
  // The removal only applies to a policy this process derived: a record that saved one keeps it.
  const { CAPABILITY_POLICY_DEFAULT } = await import('../internal/capability-policy.js')
  const policy = CAPABILITY_POLICY_DEFAULT
  const scope = settingsScope({ enabled: true, capabilityPolicy: policy, capabilityManagementEnabled: true })
  const agent = cordisAgent(undefined, { activationError: new Error('Cordis activation failed') })
  const host = hostContext(settingsContext(scope), [agent.agent])
  apply(host.ctx)
  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(scope.mutateOps, [])
  assert.equal(scope.get().capabilityPolicy, policy)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('keeps a live Cordis enable whose agent scope omits the companion services', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: false })
  const agent = cordisAgent()
  agent.agent.ctx.get = () => undefined
  const host = hostContext(settingsContext(scope), [agent.agent])
  apply(host.ctx)
  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().cordisToolsEnabled, true)
  assert.equal(executionInstalled(host.runtime), true)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => agent.definitions.has(name)), false)
  assert.deepEqual(host.ctx.logger.warnings, [])
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('rolls back an asynchronous live Cordis activation after clean disposal', async () => {
  let releaseActivation
  const activationGate = new Promise(resolve => { releaseActivation = resolve })
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: false })
  const cordis = cordisAgent(undefined, {
    activationError: new Error('Cordis activation failed'),
    activationGate,
  })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)

  scope.set({ enabled: true, cordisToolsEnabled: true })
  releaseActivation()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(scope.get().cordisToolsEnabled, false)
  assert.equal(executionInstalled(host.runtime), true)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  assert.equal(host.ctx.logger.warnings.length > 0, true)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('contains rejecting cleanup after asynchronous live Cordis activation fails', async () => {
  let releaseActivation
  const activationGate = new Promise(resolve => { releaseActivation = resolve })
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: false })
  const failing = cordisAgent(undefined, {
    activationError: new Error('Cordis activation failed'),
    activationGate,
  })
  const rejecting = cordisAgent(undefined, { throwDispose: true })
  const host = hostContext(settingsContext(scope), [failing.agent, rejecting.agent])
  apply(host.ctx)

  scope.set({ enabled: true, cordisToolsEnabled: true })
  releaseActivation()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(scope.get().cordisToolsEnabled, false)
  assert.equal(executionInstalled(host.runtime), true)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => failing.definitions.has(name)), false)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => rejecting.definitions.has(name)), false)
  assert.equal(host.ctx.logger.warnings.length > 0, true)
  const messages = host.ctx.logger.warnings.flatMap(([, error]) => errorMessages(error))
  assert.equal(messages.includes('Cordis activation failed'), true)
  assert.equal(messages.includes('Cordis disposal failed'), true)
  for (const cleanup of host.cleanups.reverse()) {
    try { await cleanup() } catch {}
  }
})

test('retains a failed provisional Cordis owner until a later cleanup succeeds', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, {
    activationError: new Error('Cordis activation failed'),
    activationGate: Promise.resolve(),
    disposeWithoutActivation: true,
    disposeFailures: 2,
  })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)
  for (let index = 0; index < 8; index += 1) await new Promise(resolve => setImmediate(resolve))

  assert.equal(scope.get().enabled, false)
  assert.equal(cordis.disposeCalls, 3)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  assert.equal(executionInstalled(host.runtime), false)

  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('aggregates initial readiness and runtime owner cleanup failures', async () => {
  let releaseActivation
  const activationGate = new Promise(resolve => { releaseActivation = resolve })
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, {
    activationError: new Error('Cordis activation failed'),
    activationGate,
  })
  const host = hostContext(settingsContext(scope), [cordis.agent], { throwSectionDispose: true })
  apply(host.ctx)
  releaseActivation()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  const messages = host.ctx.logger.warnings.flatMap(([, error]) => errorMessages(error))
  assert.equal(messages.includes('Cordis activation failed'), true)
  assert.equal(messages.includes('prompt section disposal failed'), true)
  assert.equal(scope.get().enabled, false)
  for (const cleanup of host.cleanups.reverse()) {
    try { await cleanup() } catch {}
  }
})

test('fails closed when provisional Cordis activation cannot be disposed', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, {
    activationGate: new Promise(() => {}),
    disposeWithoutActivation: true,
    throwDispose: true,
  })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cordis.pluginCalls, 1)
  scope.set({ enabled: true, cordisToolsEnabled: false })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, false)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  for (const cleanup of host.cleanups.reverse()) {
    try { await cleanup() } catch {}
  }
})

test('restores a committed Cordis configuration after live disposal rejects', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, { disposeFailures: 1 })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))

  scope.set({ enabled: true, cordisToolsEnabled: false })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(scope.get().cordisToolsEnabled, true)
  assert.equal(cordis.pluginCalls, 2)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), true)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('retries the committed Cordis owner after disposal and compensation reject', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, {
    activationErrors: [undefined, new Error('Cordis compensation failed')],
    disposeFailures: 1,
  })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))

  scope.set({ enabled: true, cordisToolsEnabled: false })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(scope.get().cordisToolsEnabled, true, JSON.stringify(scope.get()))
  assert.equal(cordis.pluginCalls, 2)
  assert.equal(host.ctx.logger.warnings.length > 0, true)

  scope.set({ enabled: true, cordisToolsEnabled: false })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cordis.pluginCalls, 2)
  assert.equal(scope.get().cordisToolsEnabled, false)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  for (const cleanup of host.cleanups.reverse()) {
    try { await cleanup() } catch {}
  }
})

test('reclaims a not-ready committed Cordis owner before replacing it', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, { disposeFailures: 2 })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))

  scope.set({ enabled: true, cordisToolsEnabled: false })
  for (let index = 0; index < 3; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().cordisToolsEnabled, true)
  assert.equal(cordis.disposeCalls, 2)
  assert.equal(cordis.pluginCalls, 1)

  scope.set({ enabled: true, cordisToolsEnabled: true, tipsEnabled: false })
  for (let index = 0; index < 5; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(cordis.disposeCalls, 3)
  assert.equal(cordis.pluginCalls, 2)
  assert.equal(scope.get().tipsEnabled, false)
  assert.equal(TEST_CORDIS_TOOL_NAMES.every(name => cordis.definitions.has(name)), true)

  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('surfaces a live configuration rollback write failure', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: false })
  scope.update = async () => { throw new Error('settings offline') }
  const agent = cordisAgent(undefined, { activationError: new Error('Cordis activation failed') })
  const host = hostContext(settingsContext(scope), [agent.agent])
  apply(host.ctx)
  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.ctx.logger.warnings.length >= 2, true)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('does not roll back a newer live update after an older update fails', async () => {
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, { disposeFailures: 1 })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))

  scope.set({ enabled: true, cordisToolsEnabled: false })
  scope.set({ enabled: true, cordisToolsEnabled: false, tipsEnabled: false })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(scope.get().cordisToolsEnabled, false)
  assert.equal(scope.get().tipsEnabled, false)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  assert.equal(host.ctx.logger.warnings.length > 0, true)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('serializes re-enable behind a pending Cordis teardown', async () => {
  let releaseTeardown
  const teardown = new Promise(resolve => { releaseTeardown = resolve })
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(teardown)
  const { agent, definitions } = cordis
  const { ctx, cleanups } = hostContext(settingsContext(scope), [agent])
  apply(ctx)
  await ctx.systemPrompt.assemble({ scope: agent })

  assert.equal(cordis.pluginCalls, 1)
  assert.deepEqual(
    TEST_CORDIS_TOOL_NAMES.filter(name => definitions.has(name)),
    TEST_CORDIS_TOOL_NAMES,
  )

  scope.set({ enabled: false, cordisToolsEnabled: true })
  scope.set({ enabled: false, cordisToolsEnabled: true })
  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(cordis.pluginCalls, 1)
  assert.deepEqual(
    TEST_CORDIS_TOOL_NAMES.filter(name => definitions.has(name)),
    TEST_CORDIS_TOOL_NAMES,
  )

  releaseTeardown()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(cordis.pluginCalls, 2)
  assert.deepEqual(
    TEST_CORDIS_TOOL_NAMES.filter(name => definitions.has(name)),
    TEST_CORDIS_TOOL_NAMES,
  )

  scope.set({ enabled: false, cordisToolsEnabled: true })
  scope.set({ enabled: true, cordisToolsEnabled: true })
  scope.set({ enabled: false, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(cordis.pluginCalls, 2)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => definitions.has(name)), false)

  for (const cleanup of cleanups.reverse()) await cleanup()
})

test('rolls back a queued live enable when installation rejects asynchronously', async () => {
  let releaseTeardown
  const teardown = new Promise(resolve => { releaseTeardown = resolve })
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(teardown)
  const options = {}
  const host = hostContext(settingsContext(scope), [cordis.agent], options)
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))

  scope.set({ enabled: false, cordisToolsEnabled: true })
  options.failPromptSection = true
  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cordis.pluginCalls, 1)

  releaseTeardown()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(scope.get().enabled, false)
  assert.equal(executionInstalled(host.runtime), false)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  assert.equal(host.ctx.logger.warnings.length > 0, true)

  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('disables and disposes while initial Cordis readiness never settles', async () => {
  const activationGate = new Promise(() => {})
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, { activationGate, disposeWithoutActivation: true })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)

  scope.set({ enabled: false, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(executionInstalled(host.runtime), false)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  await Promise.all(host.cleanups.reverse().map(cleanup => cleanup()))
})

test('host disposal cancels initial Cordis readiness without a settings transition', async () => {
  const activationGate = new Promise(() => {})
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: true })
  const cordis = cordisAgent(undefined, { activationGate, disposeWithoutActivation: true })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)

  await Promise.all(host.cleanups.reverse().map(cleanup => cleanup()))
  assert.equal(executionInstalled(host.runtime), false)
  assert.equal(host.listeners.size, 0)
  assert.equal(host.sections.length, 0)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
})

test('disables a never-ready provisional Cordis owner during live reconfiguration', async () => {
  const activationGate = new Promise(() => {})
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: false })
  const cordis = cordisAgent(undefined, { activationGate, disposeWithoutActivation: true })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)

  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cordis.pluginCalls, 1)
  scope.set({ enabled: true, cordisToolsEnabled: false })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(scope.get().cordisToolsEnabled, false)
  assert.equal(executionInstalled(host.runtime), true)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  await Promise.all(host.cleanups.reverse().map(cleanup => cleanup()))
})

test('host disposal cancels a never-ready live Cordis reconfiguration', async () => {
  const activationGate = new Promise(() => {})
  const scope = settingsScope({ enabled: true, cordisToolsEnabled: false })
  const cordis = cordisAgent(undefined, { activationGate, disposeWithoutActivation: true })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)

  scope.set({ enabled: true, cordisToolsEnabled: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cordis.pluginCalls, 1)
  await Promise.all(host.cleanups.reverse().map(cleanup => cleanup()))

  assert.equal(executionInstalled(host.runtime), false)
  assert.equal(host.listeners.size, 0)
  assert.equal(host.sections.length, 0)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
})

test('rolls back consecutive failed Cordis updates to the committed configuration', async () => {
  let releaseFirstActivation
  const firstActivation = new Promise(resolve => { releaseFirstActivation = resolve })
  const scope = settingsScope({
    enabled: true,
    cordisToolsEnabled: false,
    durableReplay: true,
    tipsEnabled: true,
  })
  const cordis = cordisAgent(undefined, {
    activationErrors: [new Error('first Cordis activation failed'), new Error('second Cordis activation failed')],
    activationGates: [firstActivation, Promise.resolve()],
  })
  const host = hostContext(settingsContext(scope), [cordis.agent])
  apply(host.ctx)
  await new Promise(resolve => setImmediate(resolve))

  scope.set({ ...scope.get(), cordisToolsEnabled: true, durableReplay: false })
  scope.set({ ...scope.get(), cordisToolsEnabled: true, durableReplay: false, tipsEnabled: false })
  releaseFirstActivation()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(cordis.pluginCalls, 2)
  assert.equal(scope.get().enabled, true)
  assert.equal(scope.get().cordisToolsEnabled, false)
  assert.equal(scope.get().durableReplay, true)
  assert.equal(scope.get().tipsEnabled, true)
  assert.equal(TEST_CORDIS_TOOL_NAMES.some(name => cordis.definitions.has(name)), false)
  for (const cleanup of host.cleanups.reverse()) await cleanup()
})

test('config schema defaults expose the settings switches', async () => {
  const expectedOrder = [
    'capabilityContextEnabled',
    'capabilityManagementEnabled',
    'capabilityPolicy',
    'capabilityRecoveryEnabled',
    'modelPreviewEnabled',
    'capabilityBaseline',
    'capabilityOverrides',
    'capabilityStatistics',
    'capabilityProfiles',
    'capabilityBudgetBytes',
    'capabilityDirectoryBytes',
    'capabilityRecoveryBytes',
    'modelPreviewTokens',
    'legacyBindingSettings',
    'enabled',
    'enhancedToolView',
    'toolHoverPreviewEnabled',
    'replViewEnabled',
    'bindingAuthorButtonVisible',
    'autoDescribeRunCode',
    'bindingUpdates',
    'canonicalizeToolCalls',
    'cordisToolsEnabled',
    'userBindingsEnabled',
    'looseTopLevelRedeclarations',
    'looseTopLevelFunctionClassRedeclarations',
    'autoRewriteImports',
    'autoStripExports',
    'autoSplitRedeclarations',
    'durableReplay',
    'retentionPayloadRuns',
    'retentionPayloadBytes',
    'retentionClusters',
    'capabilityPromptTextEnabled',
    'promptText',
    'unmeasuredCellLimit',
    'officialReplPriority',
    'editRewritesHistory',
    'tipsEnabled',
    'computeMs',
    'maxWallMs',
    'maxOldGenerationSizeMb',
    'maxNestedRunCodeDepth',
    'maxOutputBytes',
    'sampleBoundMs',
    'workerReclaimMs',
    'startupProbeMs',
    'executionSeamTimeoutMs',
    'maxValueNodes',
    'maxValueEdges',
    'maxValueArrayLength',
    'maxValueBigIntDigits',
    'tipCooldownMessages',
    'tipEscalationFailures',
  ]
  assert.deepEqual(CONFIG_FIELDS.map(field => field.key), expectedOrder)
  assert.deepEqual(CONFIG_GROUPS.map(group => group.key), ['switch', 'syntax', 'recovery', 'extensions', 'calls', 'interface', 'limits', 'capabilities'])
  assert.deepEqual(CONFIG_MODULES.map(module => module.key), ['workspace', 'extensions', 'presentation', 'experimental'])
  assert.deepEqual(CONFIG_MODULES.map(module => module.groups), [['syntax', 'recovery'], ['extensions', 'calls'], ['interface', 'limits'], ['capabilities']])
  assert.deepEqual(CONFIG_MODULES.flatMap(module => module.groups), CONFIG_GROUPS.slice(1).map(group => group.key))
  assert.deepEqual(CONFIG_GROUPS.flatMap(group => group.fields).sort(), [...expectedOrder]
    .filter(key => !['legacyBindingSettings', 'looseTopLevelRedeclarations', 'looseTopLevelFunctionClassRedeclarations', 'autoRewriteImports', 'autoStripExports', 'autoSplitRedeclarations'].includes(key))
    .sort())
  const fieldByKey = new Map(CONFIG_FIELDS.map(field => [field.key, field]))
  assert.equal(fieldByKey.get('capabilityContextEnabled').default, true)
  for (const group of CONFIG_GROUPS) {
    assert.ok(group.fields.every(key => fieldByKey.has(key)))
  }
  assert.deepEqual(CONFIG_GROUPS.find(group => group.key === 'switch').fields, ['enabled'])
  assert.deepEqual(
    CONFIG_GROUPS.find(group => group.key === 'interface').fields,
    ['enhancedToolView', 'toolHoverPreviewEnabled', 'replViewEnabled', 'bindingAuthorButtonVisible'],
  )
  assert.deepEqual(
    CONFIG_GROUPS.find(group => group.key === 'calls').fields,
    ['autoDescribeRunCode', 'canonicalizeToolCalls'],
  )
  assert.deepEqual(
    CONFIG_GROUPS.find(group => group.key === 'syntax').fields,
    ['bindingUpdates'],
  )
  assert.deepEqual(
    CONFIG_GROUPS.find(group => group.key === 'recovery').fields,
    ['durableReplay', 'editRewritesHistory', 'unmeasuredCellLimit', 'officialReplPriority', 'tipsEnabled', 'tipCooldownMessages', 'tipEscalationFailures'],
  )
  assert.deepEqual(
    CONFIG_GROUPS.find(group => group.key === 'extensions').fields,
    ['userBindingsEnabled', 'cordisToolsEnabled'],
  )
  const defaults = resolveConfig((await Config['~standard'].validate({})).value)
  assert.equal(inject.includes('commands'), false)
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.enhancedToolView, true)
  assert.equal(defaults.toolHoverPreviewEnabled, true)
  assert.equal(defaults.autoDescribeRunCode, true)
  assert.equal(defaults.cordisToolsEnabled, false)
  assert.equal(defaults.userBindingsEnabled, true)
  assert.equal(defaults.officialReplPriority, false)
  const bindingsOff = resolveConfig((await Config['~standard'].validate({ userBindingsEnabled: false })).value)
  assert.equal(bindingsOff.userBindingsEnabled, false)
  assert.equal(defaults.looseTopLevelFunctionClassRedeclarations, true)
  const invalid = await Config['~standard'].validate({ enabled: 'yes' })
  assert.equal(invalid.issues[0].path[0], 'enabled')
  const ns = resolveConfig((await Config['~standard'].validate({ enabled: false })).value)
  assert.equal(ns.enabled, false)
  const native = resolveConfig((await Config['~standard'].validate({ enhancedToolView: false })).value)
  assert.equal(native.enhancedToolView, false)
  const hoverOff = resolveConfig((await Config['~standard'].validate({ toolHoverPreviewEnabled: false })).value)
  assert.equal(hoverOff.toolHoverPreviewEnabled, false)
  const autoDescribe = resolveConfig((await Config['~standard'].validate({ autoDescribeRunCode: true })).value)
  assert.equal(autoDescribe.autoDescribeRunCode, true)
  const cordis = resolveConfig((await Config['~standard'].validate({ cordisToolsEnabled: true })).value)
  assert.equal(cordis.cordisToolsEnabled, true)
})

test('applies a volatile-only configuration update through the loader event', async () => {
  const host = hostContext()
  const live = { enabled: true }
  const activation = apply(host.ctx, { enabled: { get: () => live.enabled } })
  await activation
  await new Promise(resolve => setImmediate(resolve))
  assert.ok((host.listeners.get('tools/execute') ?? []).length > 0)
  const volatileListeners = host.listeners.get('loader/volatile-update') ?? []
  assert.equal(volatileListeners.length, 1)
  live.enabled = false
  volatileListeners[0]()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.listeners.get('tools/execute'), undefined)
})

test('re-attaching the execution seam keeps the committed volatile configuration', async () => {
  const host = hostContext()
  const live = { enabled: true, maxWallMs: 600_000 }
  const config = {
    enabled: { get: () => live.enabled },
    maxWallMs: { get: () => live.maxWallMs },
  }
  const originalInject = host.ctx.inject
  const seamInjections = []
  host.ctx.inject = (names, callback) => {
    if (!names.includes('codeRuntime') && !names.includes('ptcRuntime')) {
      return originalInject(names, callback)
    }
    if (!names.includes('codeRuntime')) return () => {}
    const cleanups = []
    const scope = {
      ...host.ctx,
      effect(register) {
        cleanups.push(register())
        return () => {}
      },
    }
    const entry = { names, callback, scope, cleanups }
    seamInjections.push(entry)
    callback(scope)
    return () => {}
  }
  await apply(host.ctx, config)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok((host.listeners.get('tools/execute') ?? []).length > 0)

  const volatileListeners = host.listeners.get('loader/volatile-update') ?? []
  assert.equal(volatileListeners.length, 1)
  live.enabled = false
  live.maxWallMs = 120_000
  volatileListeners[0]()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.listeners.get('tools/execute'), undefined)
  assert.equal(host.sections.length, 0)

  const previous = seamInjections.pop()
  for (const cleanup of previous.cleanups.reverse()) cleanup?.()
  host.ctx.inject(previous.names, previous.callback)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.listeners.get('tools/execute'), undefined)
  assert.equal(host.sections.length, 0)
})

test('runtime config rejects an invalid enabled value', () => {
  assert.throws(() => resolveConfig({ enabled: 'yes' }), /enabled must be a boolean/)
  assert.throws(() => resolveConfig({ toolHoverPreviewEnabled: 'yes' }), /toolHoverPreviewEnabled must be a boolean/)
  assert.throws(() => resolveConfig({ enhancedToolView: 'yes' }), /enhancedToolView must be a boolean/)
  assert.throws(() => resolveConfig({ autoDescribeRunCode: 'yes' }), /autoDescribeRunCode must be a boolean/)
  assert.throws(() => resolveConfig({ cordisToolsEnabled: 'yes' }), /cordisToolsEnabled must be a boolean/)
})
