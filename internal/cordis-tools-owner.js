import * as CordisTools from '@deepseek-ai/dsh-tool-cordis'
import * as CordisSkillFilesystem from '@deepseek-ai/dsh-skill-filesystem'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { RUN_CODE } from './runtime-bridge-owner.js'
import { hasProgramToolInventory, hostProgramToolDefinition, sessionExecutionAvailable, usesToolRegistryRoots } from './host-tool-sdk.js'

const CORDIS_PRESET_ID = 'cordis'
const COMPANION_SKILL_NAMES = Object.freeze(['dsh-doc', 'cordis-plugin-development'])
const CORDIS_SKILL_PROVIDER = 'ptc-plus-cordis'
const COMPANION_SKILL_TOOL = 'skill'
const COMPANION_PACKAGE_LAYOUTS = Object.freeze([
  Object.freeze({
    name: '@deepseek-ai/dsh-agent-preset',
    skillRoot: directory => join(directory, 'skills'),
  }),
  Object.freeze({
    name: '@deepseek-ai/dsh-agent-presets',
    skillRoot: directory => join(directory, 'presets', CORDIS_PRESET_ID, 'skills'),
  }),
])

function exactCompanionCandidates(observation, skillName) {
  if (Array.isArray(observation)) {
    return observation.filter(candidate => candidate?.name === skillName)
  }
  if (observation === null || typeof observation !== 'object'
    || !Array.isArray(observation.candidates)) return observation
  return {
    ...observation,
    candidates: observation.candidates.filter(candidate => candidate?.name === skillName),
  }
}

function exactCompanionProvider(provider, skillName) {
  if (provider === null || typeof provider !== 'object'
    || typeof provider.name !== 'string'
    || typeof provider.list !== 'function'
    || typeof provider.get !== 'function') {
    throw new Error('ptc-plus: DSH Cordis Skill provider is incompatible')
  }
  return {
    ...provider,
    async list(options) {
      return exactCompanionCandidates(await Reflect.apply(provider.list, provider, [options]), skillName)
    },
    async get(candidate, options) {
      if (candidate?.name !== skillName) return undefined
      const skill = await Reflect.apply(provider.get, provider, [candidate, options])
      return skill?.name === skillName ? skill : undefined
    },
  }
}

function exactCompanionSkillPlugin(skillFilesystemPlugin, skillName) {
  return {
    ...skillFilesystemPlugin,
    apply(pluginCtx, config) {
      if (typeof pluginCtx?.extend !== 'function') {
        throw new Error('ptc-plus: cordisToolsEnabled requires the DSH Context.extend API')
      }
      const skills = pluginCtx.get?.('skills')
      if (typeof skills?.registerProvider !== 'function') {
        throw new Error('ptc-plus: cordisToolsEnabled requires the DSH skills.registerProvider API')
      }
      const facade = new Proxy(skills, {
        get(target, property) {
          if (property === 'registerProvider') {
            return create => target.registerProvider(control => exactCompanionProvider(create(control), skillName))
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      return skillFilesystemPlugin.apply(pluginCtx.extend({ skills: facade }), config)
    },
  }
}

function requireFiberServices(agent, fiber, owner) {
  if (typeof agent?.ctx?.get !== 'function') {
    throw new Error('ptc-plus: cordisToolsEnabled requires the DSH agent Context.get API')
  }
  if (fiber.inject === null || typeof fiber.inject !== 'object' || Array.isArray(fiber.inject)) {
    throw new Error(`ptc-plus: DSH Context.plugin did not expose resolved ${owner} service dependencies`)
  }
  const missing = Object.keys(fiber.inject).filter(service => agent.ctx.get(service) === undefined)
  if (missing.length > 0) {
    throw new Error(
      `ptc-plus: cordisToolsEnabled requires DSH services: ${missing.join(', ')}`,
    )
  }
}

/**
 * Companion surfaces the agent scope decides for itself.
 *
 * A scope composes its own tools, preset service and Skill service, so one that
 * omits any of them is not a scope this plugin publishes in yet: the host keeps
 * authority over the composition, and the missing member can appear later (a
 * tool registered after this owner loaded, a service provided by a plugin that
 * loads later). Such an agent therefore stays deferred instead of becoming a
 * failure, which also keeps this plugin's unavailability out of the host
 * operation that created it. `undefined` reports a scope without the public
 * `Context.get` API, whose contradiction the activation guard owns.
 *
 * @param {object} agent - the DSH agent scope.
 * @returns {string[]|undefined} the missing companion surfaces, if any.
 */
function absentCompanionSurfaces(agent) {
  if (typeof agent?.ctx?.get !== 'function') return undefined
  const missing = []
  const tools = agent.ctx.get('tools') ?? agent.ctx.tools
  if (!sessionExecutionAvailable(tools, agent, RUN_CODE)) missing.push(`the ${RUN_CODE} tool`)
  if (hostProgramToolDefinition(tools, agent, COMPANION_SKILL_TOOL) === undefined) {
    missing.push(`the ${COMPANION_SKILL_TOOL} tool`)
  }
  if (agent.ctx.get('agentPresets') === undefined) missing.push('the agentPresets service')
  if (agent.ctx.get('skills') === undefined) missing.push('the skills service')
  return missing
}

/**
 * Read the services the mount publishes through, and reject a scope whose
 * exposed service contradicts their public contract. Whether a companion surface
 * exists at all is decided before the mount ([`absentCompanionSurfaces`]): this
 * guard owns the shapes, so a service that is present but does not expose the
 * API the mount calls is a host contradiction rather than a deferred surface.
 */
function requireCompanionServices(agent) {
  if (typeof agent?.ctx?.get !== 'function') {
    throw new Error('ptc-plus: cordisToolsEnabled requires the DSH agent Context.get API')
  }
  const agentPresets = agent.ctx.get('agentPresets')
  if (typeof agentPresets?.resolve !== 'function') {
    throw new Error('ptc-plus: cordisToolsEnabled requires the DSH agentPresets.resolve API')
  }
  const skills = agent.ctx.get('skills')
  if (typeof skills?.registerProvider !== 'function'
    || typeof skills.list !== 'function' || typeof skills.get !== 'function') {
    throw new Error('ptc-plus: cordisToolsEnabled requires the DSH skills registerProvider/list/get APIs')
  }
  return { agentPresets, skills }
}

function companionSkill(directory, fileExists) {
  const skillName = COMPANION_SKILL_NAMES.find(name => fileExists(join(directory, name, 'SKILL.md')))
  return skillName === undefined ? undefined : { skillRoot: directory, skillName }
}

/** Resolve the official Cordis companion Skill across DSH preset generations. */
export async function resolveCompanionSkillResource(agentPresets, options = {}) {
  const preset = await agentPresets.resolve(CORDIS_PRESET_ID)
  const resolution = typeof options === 'function' ? options() : options
  const fileExists = resolution.fileExists ?? existsSync
  if (typeof preset?.broken === 'string' && preset.broken.length > 0) {
    throw new Error(`ptc-plus: DSH cordis preset is unavailable: ${preset.broken}`)
  }
  if (preset?.path !== undefined) {
    if (typeof preset.path !== 'string' || !isAbsolute(preset.path)) {
      throw new Error('ptc-plus: DSH cordis preset did not expose an absolute composition path')
    }
    const directory = join(dirname(preset.path), 'skills')
    const resource = companionSkill(directory, fileExists)
    if (resource === undefined) {
      throw new Error(`ptc-plus: DSH cordis preset does not contain a supported companion SKILL.md beside its composition`)
    }
    return resource
  }

  for (const layout of COMPANION_PACKAGE_LAYOUTS) {
    const pkg = resolution.packageOf?.(layout.name, resolution.packageBaseUrl)
    if (pkg === undefined) continue
    if (pkg?.name !== layout.name || typeof pkg.dir !== 'string' || !isAbsolute(pkg.dir)) {
      throw new Error(`ptc-plus: DSH pluginPackages returned an invalid ${layout.name} package resource`)
    }
    const directory = layout.skillRoot(pkg.dir)
    const resource = companionSkill(directory, fileExists)
    if (resource !== undefined) return resource
  }

  if (resolution.packageOf === undefined && resolution.resolveLegacyPackageManifest !== undefined) {
    let manifest
    try {
      manifest = resolution.resolveLegacyPackageManifest('@deepseek-ai/dsh-agent-presets/package.json')
    } catch (error) {
      if (error?.code !== 'MODULE_NOT_FOUND' && error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error
    }
    if (manifest !== undefined) {
      const directory = join(dirname(manifest), 'presets', CORDIS_PRESET_ID, 'skills')
      const resource = companionSkill(directory, fileExists)
      if (resource !== undefined) return resource
    }
  }
  throw new Error(`ptc-plus: the active DSH installation does not publish a loadable official companion Skill through its package-resolution surface`)
}

function matchesOfficialSkill(skill, skillName, path) {
  return skill?.name === skillName && skill.path === path && skill.resourceBase?.host === undefined
}

async function requireCompanionSkill(skills, lookup, skillName, hostSkillPath) {
  const catalog = await skills.list(lookup)
  const owned = hostSkillPath === undefined
    ? catalog.filter(skill => skill?.provider === CORDIS_SKILL_PROVIDER)
    : catalog.filter(skill => matchesOfficialSkill(skill, skillName, hostSkillPath))
  const summary = owned[0]
  if (owned.length !== 1 || summary?.name !== skillName
    || summary.invocation?.modelInvocable !== true) {
    throw new Error(`ptc-plus: official Cordis Skill provider must publish exactly ${JSON.stringify(skillName)} as model-invocable`)
  }
  const skill = await skills.get(skillName, lookup)
  if (skill == null || skill.provider !== summary.provider
    || (hostSkillPath !== undefined && !matchesOfficialSkill(skill, skillName, hostSkillPath))
    || skill.invocation?.modelInvocable !== true
    || typeof skill.content !== 'string'
    || skill.content.length === 0) {
    throw new Error(`ptc-plus: official Cordis companion Skill ${JSON.stringify(skillName)} is not loadable`)
  }
}

function createCordisInspectLeases(ctx) {
  let cordisInspect
  const requireCordisInspect = () => {
    if (typeof ctx?.get !== 'function') {
      throw new Error('ptc-plus: cordisToolsEnabled requires the DSH Context.get API')
    }
    cordisInspect ??= ctx.get('cordisInspect')
    if (typeof cordisInspect?.register !== 'function') {
      throw new Error('ptc-plus: cordisToolsEnabled requires the DSH cordisInspect.register API')
    }
    return cordisInspect
  }
  const providers = new Map()

  const register = (registration) => {
    const id = registration?.manifest?.id
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('ptc-plus: Cordis inspect registration requires a non-empty manifest id')
    }
    let provider = providers.get(id)
    if (provider === undefined) {
      const registrations = new Set([registration])
      const delegated = {
        ...registration,
        query(...args) {
          const current = registrations.values().next().value
          return Reflect.apply(current.query, current, args)
        },
      }
      provider = {
        manifest: registration.manifest,
        registrations,
        dispose: requireCordisInspect().register(delegated),
      }
      if (typeof provider.dispose !== 'function') {
        throw new Error(`ptc-plus: Cordis inspect provider "${id}" did not return a disposer`)
      }
      providers.set(id, provider)
    } else {
      if (!isDeepStrictEqual(provider.manifest, registration.manifest)) {
        throw new Error(`ptc-plus: Cordis inspect provider "${id}" changed its manifest across agent scopes`)
      }
      provider.registrations.add(registration)
    }
    let active = true
    return () => {
      if (!active) return
      active = false
      provider.registrations.delete(registration)
      if (provider.registrations.size > 0) return
      providers.delete(id)
      provider.dispose()
    }
  }

  const facade = new Proxy({}, {
    get(_target, property) {
      if (property === 'register') return register
      const target = requireCordisInspect()
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  return Object.freeze({
    plugin(cordisPlugin) {
      return {
        ...cordisPlugin,
        apply(pluginCtx, config) {
          if (typeof pluginCtx?.extend !== 'function') {
            throw new Error('ptc-plus: cordisToolsEnabled requires the DSH Context.extend API')
          }
          return cordisPlugin.apply(pluginCtx.extend({ cordisInspect: facade }), config)
        },
      }
    },
    dispose() {
      const failures = []
      for (const provider of providers.values()) {
        try {
          provider.dispose()
        } catch (error) {
          failures.push(error)
        }
      }
      providers.clear()
      if (failures.length > 0) {
        throw new AggregateError(failures, 'ptc-plus Cordis inspect lease disposal failed')
      }
    },
  })
}

/** Own the official Cordis tool and companion Skill fibers in PTC agent scopes. */
export function createCordisToolsOwner(
  ctx,
  cordisPlugin = CordisTools,
  skillFilesystemPlugin = CordisSkillFilesystem,
  companionResolution = undefined,
) {
  if (typeof ctx?.agents?.list !== 'function') {
    throw new Error('ptc-plus: cordisToolsEnabled requires the DSH agents.list API')
  }
  const mounts = new Map()
  const pending = new Set()
  const unobservable = new WeakSet()
  // Agent scopes this owner withdrew from, keyed by the failure it reported.
  const withdrawn = new Map()
  const cordisInspectLeases = createCordisInspectLeases(ctx)
  const scopedCordisPlugin = cordisInspectLeases.plugin(cordisPlugin)
  const packageBaseUrl = ctx.baseUrl
  const skillResolution = companionResolution ?? (() => {
    const pluginPackages = ctx.get?.('pluginPackages')
    return {
      packageOf: pluginPackages === undefined
        ? undefined
        : (name, parentURL) => {
            if (typeof pluginPackages?.packageOf !== 'function') {
              throw new Error('ptc-plus: cordisToolsEnabled requires the DSH pluginPackages.packageOf API')
            }
            return pluginPackages.packageOf(name, parentURL)
          },
      packageBaseUrl,
      resolveLegacyPackageManifest: pluginPackages === undefined && typeof packageBaseUrl === 'string'
        ? specifier => createRequire(packageBaseUrl).resolve(specifier)
        : undefined,
    }
  })
  let disposed = false

  const leafErrors = error => error instanceof AggregateError
    ? error.errors.flatMap(leafErrors)
    : [error]
  const activationCleanupError = (activationError, cleanupError) => new AggregateError(
    [...new Set([...leafErrors(activationError), ...leafErrors(cleanupError)])],
    'ptc-plus: Cordis activation and cleanup failed',
    { cause: activationError },
  )

  const disposeMount = (agent, mount) => {
    mount.disposed = true
    if (mount.disposal === undefined) {
      const operation = (async () => {
        const failures = []
        const fibers = [...mount.fibers].reverse()
        const results = await Promise.allSettled(fibers.map(fiber => {
          try {
            return Promise.resolve(fiber.dispose())
          } catch (error) {
            return Promise.reject(error)
          }
        }))
        for (let index = 0; index < results.length; index += 1) {
          const result = results[index]
          const fiber = fibers[index]
          if (result.status === 'rejected') failures.push(result.reason)
          else {
            const ownedIndex = mount.fibers.indexOf(fiber)
            if (ownedIndex !== -1) mount.fibers.splice(ownedIndex, 1)
          }
        }
        if (failures.length > 0) {
          throw new AggregateError(failures, 'ptc-plus Cordis agent mount disposal failed')
        }
      })()
      mount.disposal = operation
      operation.then(
        () => { if (mount.disposal === operation) mount.disposal = undefined },
        () => { if (mount.disposal === operation) mount.disposal = undefined },
      )
    }
    return mount.disposal.then(() => {
      if (mounts.get(agent) === mount) mounts.delete(agent)
    })
  }

  const disposeAgent = async (agent) => {
    pending.delete(agent)
    withdrawn.delete(agent)
    const mount = mounts.get(agent)
    if (mount === undefined) return
    await disposeMount(agent, mount)
  }

  const installAgent = (agent) => {
    if (disposed) return Promise.resolve()
    if (withdrawn.has(agent)) return Promise.resolve()
    const mounted = mounts.get(agent)
    if (mounted !== undefined) {
      return mounted.withdrawn === true ? Promise.resolve() : mounted.activation
    }
    const tools = (agent?.ctx?.get?.('tools') ?? agent?.ctx?.tools)
    if (usesToolRegistryRoots(tools) && sessionExecutionAvailable(tools, agent, RUN_CODE)
      && !hasProgramToolInventory(tools, agent) && !unobservable.has(agent)) {
      unobservable.add(agent)
      ctx.logger?.warn?.('ptc-plus: Cordis companion requires the PTC Plus registry adapter to verify the Skill tool in this scope')
    }
    const absent = absentCompanionSurfaces(agent)
    if (absent !== undefined && absent.length > 0) {
      pending.add(agent)
      return Promise.resolve()
    }
    pending.delete(agent)
    if (typeof agent.ctx.plugin !== 'function') {
      throw new Error('ptc-plus: cordisToolsEnabled requires the DSH agent Context.plugin API')
    }
    const mount = {
      fibers: [],
      activation: undefined,
      disposal: undefined,
      activated: false,
      disposed: false,
      withdrawn: false,
    }
    mounts.set(agent, mount)
    mount.activation = Promise.resolve().then(async () => {
      const { agentPresets, skills } = requireCompanionServices(agent)
      const { skillRoot, skillName } = await resolveCompanionSkillResource(agentPresets, skillResolution)
      if (mount.disposed) return
      // Only the active revision joined by this agent proves tool ownership.
      // The filesystem provider can already serve the Skill on its own.
      const hostTools = agentPresets.inspectCompositions?.(agent.ctx).some(composition =>
        composition.modules.some(row => row.moduleName === '@deepseek-ai/dsh-tool-cordis'))
      const lookup = { cwd: agent.session?.header?.cwd, scope: agent }
      const path = join(skillRoot, skillName, 'SKILL.md')
      const hostSkill = (await skills.list(lookup)).some(skill => matchesOfficialSkill(skill, skillName, path))
      if (mount.disposed) return
      if (!hostSkill) {
        const scopedSkillPlugin = exactCompanionSkillPlugin(skillFilesystemPlugin, skillName)
        const skillFiber = agent.ctx.plugin(scopedSkillPlugin, {
          providerName: CORDIS_SKILL_PROVIDER,
          includeDefaultRoots: false,
          bundledSkillDir: skillRoot,
          watch: false,
        })
        if (typeof skillFiber?.dispose !== 'function') {
          throw new Error('ptc-plus: DSH Context.plugin did not return a disposable Cordis Skill fiber')
        }
        mount.fibers.push(skillFiber)
        requireFiberServices(agent, skillFiber, 'Cordis Skill')
        await Promise.resolve(skillFiber)
        if (mount.disposed) return
      }
      if (!hostTools) {
        const cordisFiber = agent.ctx.plugin(scopedCordisPlugin)
        if (typeof cordisFiber?.dispose !== 'function') {
          throw new Error('ptc-plus: DSH Context.plugin did not return a disposable Cordis tool fiber')
        }
        mount.fibers.push(cordisFiber)
        requireFiberServices(agent, cordisFiber, 'Cordis tool')
        await Promise.resolve(cordisFiber)
        if (mount.disposed) return
      }

      await requireCompanionSkill(skills, lookup, skillName, hostSkill ? path : undefined)
      if (mount.disposed) return
      mount.activated = true
    }).catch(async error => {
      if (!mount.disposed) {
        try {
          await disposeMount(agent, mount)
        } catch (cleanupError) {
          throw activationCleanupError(error, cleanupError)
        }
      }
      throw error
    })
    return mount.activation
  }

  /**
   * Report one agent scope this owner cannot serve and stop retrying it.
   *
   * A scope whose exposed preset, services, provider or fiber activation
   * contradicts the DSH contract is not repaired by a later tool registration,
   * and DSH sessions create many scopes, so the same failure is reported once
   * per scope instead of once per turn. The mount is marked so later calls
   * resolve immediately rather than repeating the attempt and its diagnostic.
   */
  const withdraw = (agent, error) => {
    const mount = mounts.get(agent)
    if (mount !== undefined) mount.withdrawn = true
    pending.delete(agent)
    const message = error instanceof Error ? error.message : String(error)
    if (withdrawn.get(agent) === message) return
    withdrawn.set(agent, message)
    ctx.logger?.warn?.('ptc-plus: Cordis companion tooling withdrew from an agent scope', error)
  }

  /**
   * Install for a call the host makes on its own behalf.
   *
   * The public host lifecycle announces `agent/created` serially and rejects
   * `agents.create()` when a listener rejects, so a scope this owner cannot
   * serve must withdraw instead of failing an operation another plugin asked
   * for. Install-time enumeration stays strict: there the plugin speaks for
   * what it claims to have published, and `ready` reports the same failure.
   */
  const installForHost = (agent) => {
    let activation
    try {
      activation = installAgent(agent)
    } catch (error) {
      withdraw(agent, error)
      return Promise.resolve()
    }
    return Promise.resolve(activation).catch(error => {
      withdraw(agent, error)
    })
  }

  const promptAssembly = async (_assembly, context, next) => {
    const agent = context?.scope
    if (agent === undefined || mounts.get(agent)?.activated === true) return next()
    await installForHost(agent)
    const mount = mounts.get(agent)
    if (disposed || mount?.activated !== true || mount.fibers.length === 0) return next()
    if (typeof ctx.systemPrompt?.assemble !== 'function') {
      throw new Error('ptc-plus: cordisToolsEnabled requires the DSH systemPrompt.assemble API')
    }
    return ctx.systemPrompt.assemble(context)
  }
  const retryPending = () => {
    if (disposed || pending.size === 0) return
    queueMicrotask(() => {
      if (disposed) return
      for (const agent of [...pending]) {
        void Promise.resolve().then(() => installAgent(agent)).catch(error => {
          withdraw(agent, error)
        })
      }
    })
  }
  let stopCreated
  let stopDisposed
  let stopPromptAssembly
  let stopToolsChange
  let initialActivations
  try {
    stopPromptAssembly = ctx.on('system-prompt/assemble', promptAssembly, { prepend: true })
    stopCreated = ctx.on('agent/created', ({ agent }) => installForHost(agent))
    stopDisposed = ctx.on('agent/disposed', ({ agent }) => disposeAgent(agent))
    stopToolsChange = ctx.on('tools/change', retryPending)
    initialActivations = ctx.agents.list().map(installAgent)
  } catch (error) {
    stopToolsChange?.()
    stopDisposed?.()
    stopCreated?.()
    stopPromptAssembly?.()
    for (const [agent, mount] of mounts) {
      void mount.activation?.catch(() => {})
      void disposeMount(agent, mount)
    }
    cordisInspectLeases.dispose()
    throw error
  }

  let disposal
  let leasesDisposed = false
  const dispose = () => {
    if (disposal !== undefined) return disposal
    disposed = true
    stopToolsChange?.()
    stopToolsChange = undefined
    stopDisposed?.()
    stopDisposed = undefined
    stopCreated?.()
    stopCreated = undefined
    stopPromptAssembly?.()
    stopPromptAssembly = undefined
    pending.clear()
    withdrawn.clear()
    const owned = [...mounts.entries()]
    const attempts = owned.map(([agent, mount]) => disposeMount(agent, mount))
    const operation = Promise.allSettled(attempts).then(results => {
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (!leasesDisposed) {
        try {
          cordisInspectLeases.dispose()
          leasesDisposed = true
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'ptc-plus Cordis disposal failed')
    })
    disposal = operation
    operation.then(
      () => { if (disposal === operation) disposal = undefined },
      () => { if (disposal === operation) disposal = undefined },
    )
    return operation
  }
  const ready = Promise.all(initialActivations).then(() => undefined).catch(async error => {
    try {
      await dispose()
    } catch (cleanupError) {
      throw activationCleanupError(error, cleanupError)
    }
    throw error
  })
  return Object.freeze({
    ready,
    dispose,
  })
}
