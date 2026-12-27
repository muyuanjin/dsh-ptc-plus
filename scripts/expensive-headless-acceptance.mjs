import { hasToolsSdk, sdkDeclarations } from './sdk-declarations.mjs'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  PTC_DIRECT_TOOLS,
  auditEditCalls,
  auditEditTransports,
  auditProgramWork,
  auditModelRequests,
  auditRequestHeaders,
  auditSystemPrompts,
  auditRuntimeContexts,
  auditBindingWorkflow,
  collectModelText as collectText,
  collectTrajectoryFacts,
  isRuntimeContextSource,
  machineBudgetFailures,
  positiveInteger,
  validateEditTransports,
  validateGuardMismatchEdits,
  validateProgramWork,
  validateMachineBudget,
  validateRequestHeaderPolicy,
  validateRuntimeContextConfig,
} from './acceptance-contract.mjs'
import { runCanaryThenConcurrent } from './acceptance-orchestration.mjs'
import {
  scenarioMarkdown,
  summarizeRuntimeSnapshots,
  summaryMarkdown,
} from './expensive-acceptance-report.mjs'
import {
  HEADLESS_TOOLS_MODE,
  NEUTRAL_PERSONA,
  createProcessRunner,
  dshInvocation,
  formatHeadlessError,
  parseConfigDump,
  parseEvents,
  preflightHeadlessHost,
  preflightKeylessVerify,
  prepareHeadlessConfigs,
  requiredModelRuntime,
  resolveHeadlessProvider,
  runHeadlessTask,
  validateHeadlessRuntimeConfig,
  validateNeutralConfig,
  windowsPath,
  withOwnedPath,
} from './headless-host.mjs'

export { summarizeRuntimeSnapshots } from './expensive-acceptance-report.mjs'
export { parseEvents } from './headless-host.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const runProcess = createProcessRunner(repoRoot)
const defaultScenarioFile = join(repoRoot, 'scripts', 'expensive-acceptance-scenarios.json')
const neutralPersona = NEUTRAL_PERSONA
export const MAX_MODEL_RESULT_CHARS = 8_192

// The managed variants freeze one reproducible capability policy without a
// local statistics store: adaptive allocation over the common baseline, one
// closed member and one explicitly Host-disclosed member.
export const MANAGED_PTC_PLUS = Object.freeze({
  capabilityManagementEnabled: true,
  capabilityContextEnabled: true,
  capabilityPolicy: JSON.stringify({
    schema: 'ptc-capability-policy/v1',
    defaults: { availability: 'enabled', disclosure: 'adaptive' },
    categories: {},
    mcpServers: {},
    items: { 'tools.write': { availability: 'closed' }, 'tools.pwsh': { disclosure: 'host' } },
    allocation: { baseline: true, statistics: false, budget: true },
  }),
  capabilityStatistics: JSON.stringify({ enabled: false, windowSize: 100, minimumSamples: 10, fullThreshold: 0.5 }),
  capabilityBudgetBytes: 16_384,
  capabilityDirectoryBytes: 2_048,
})

export function parseAcceptanceConfig(text, label = 'DSH config dump') {
  return parseConfigDump(text, label)
}

export function validateAcceptanceConfig(rows, runtime, expectations = {}) {
  validateNeutralConfig(rows, 'acceptance config', 'enabled')
  validateHeadlessRuntimeConfig(rows, 'acceptance config', runtime)
  const ptcPlus = rows.find(row => row?.id === 'ptc-plus')
  if (expectations.looseTopLevelFunctionClassRedeclarations === true) {
    if (ptcPlus?.config?.looseTopLevelFunctionClassRedeclarations !== true) {
      throw new Error('acceptance config does not enable looseTopLevelFunctionClassRedeclarations')
    }
  }
  if (expectations.managed === true) {
    const policy = typeof ptcPlus?.config?.capabilityPolicy === 'string'
      ? JSON.parse(ptcPlus.config.capabilityPolicy)
      : undefined
    if (ptcPlus?.config?.capabilityManagementEnabled !== true
      || ptcPlus?.config?.capabilityContextEnabled !== true
      || policy?.schema !== 'ptc-capability-policy/v1'
      || policy?.defaults?.disclosure !== 'adaptive'
      || policy?.items?.['tools.write']?.availability !== 'closed'
      || policy?.items?.['tools.pwsh']?.disclosure !== 'host') {
      throw new Error('acceptance config does not carry the managed capability fixture')
    }
  }
  for (const id of expectations.disabledModules ?? []) {
    if (rows.find(row => row?.id === id)?.disabled !== true) {
      throw new Error(`acceptance config does not disable module ${id}`)
    }
  }
  return true
}

export function valueContains(root, expected) {
  if (typeof expected !== 'string') throw new TypeError('expected value fragment must be a string')
  const pending = [root]
  const seen = new Set()
  while (pending.length > 0) {
    const current = pending.pop()
    if (current === null || (typeof current !== 'object' && typeof current !== 'function')) {
      if (String(current).includes(expected)) return true
      continue
    }
    if (seen.has(current)) continue
    seen.add(current)
    for (const key of Reflect.ownKeys(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key)
      if (descriptor !== undefined && Object.hasOwn(descriptor, 'value')) pending.push(descriptor.value)
    }
  }
  return false
}

function sourceUserPrompts(events) {
  return events.flatMap(event => {
    if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') return []
    return [collectText(event.data?.content).join('\n')]
  })
}

function renderTemplate(value, variables) {
  if (typeof value !== 'string') return value
  return value.replace(/\{\{([a-zA-Z][a-zA-Z0-9]*)\}\}/g, (_, name) => {
    if (!Object.hasOwn(variables, name)) throw new Error(`unknown acceptance template variable ${name}`)
    return String(variables[name])
  })
}

function renderTree(value, variables) {
  if (Array.isArray(value)) return value.map(item => renderTree(item, variables))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderTree(item, variables)]))
  }
  if (typeof value === 'string') {
    const match = value.match(/^\{\{([a-zA-Z][a-zA-Z0-9]*)\}\}$/)
    if (match !== null) {
      if (!Object.hasOwn(variables, match[1])) throw new Error(`unknown acceptance template variable ${match[1]}`)
      return variables[match[1]]
    }
  }
  return renderTemplate(value, variables)
}

function assertScenarioDescriptor(value, ids) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('acceptance scenario must be an object')
  if (typeof value.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id)) {
    throw new Error('acceptance scenario id must be a lowercase kebab-case string')
  }
  if (ids.has(value.id)) throw new Error(`duplicate acceptance scenario id ${value.id}`)
  ids.add(value.id)
  if (typeof value.title !== 'string' || value.title.trim() === '') throw new Error(`${value.id}: title is required`)
  if (typeof value.task !== 'string' || value.task.trim() === '') throw new Error(`${value.id}: task is required`)
  if (typeof value.default !== 'boolean') throw new Error(`${value.id}: default must be a boolean`)
  const variantName = name => typeof name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
  if (value.variant !== undefined && !variantName(value.variant)) {
    throw new Error(`${value.id}: variant must be a kebab-case name`)
  }
  if (value.phases !== undefined) {
    if (!Array.isArray(value.phases) || value.phases.length === 0) throw new Error(`${value.id}: phases must be a non-empty array`)
    for (const [index, phase] of value.phases.entries()) {
      if (phase === null || typeof phase !== 'object' || Array.isArray(phase)
        || typeof phase.task !== 'string' || phase.task.trim() === ''
        || Object.keys(phase).some(key => !['task', 'variant'].includes(key))
        || (phase.variant !== undefined && !variantName(phase.variant))) {
        throw new Error(`${value.id}: phase ${index + 1} requires a task and an optional variant name`)
      }
    }
  }
  if (value.expect === null || typeof value.expect !== 'object' || Array.isArray(value.expect)) {
    throw new Error(`${value.id}: expect must be an object`)
  }
  for (const field of ['systemIncludes', 'systemExcludes', 'sdkIncludes', 'sdkExcludes', 'forbiddenDiagnosticCodes']) {
    const fragments = value.expect[field]
    if (fragments !== undefined
      && (!Array.isArray(fragments) || fragments.length === 0
        || fragments.some(fragment => typeof fragment !== 'string' || fragment === ''))) {
      throw new Error(`${value.id}.expect.${field} must be a non-empty array of literals`)
    }
  }
  if (value.expect.systemChanges !== undefined
    && (!Number.isSafeInteger(value.expect.systemChanges) || value.expect.systemChanges < 0)) {
    throw new Error(`${value.id}.expect.systemChanges must be a non-negative safe integer`)
  }
  if (value.expect.childSession !== undefined) {
    const child = value.expect.childSession
    if (child === null || typeof child !== 'object' || Array.isArray(child)) {
      throw new Error(`${value.id}.expect.childSession must be an object`)
    }
    if (child.runtimeContexts !== undefined) validateRuntimeContextConfig(child.runtimeContexts)
    if (child.machineBudget !== undefined) validateMachineBudget(child.machineBudget, `${value.id}.expect.childSession.machineBudget`)
    for (const field of ['systemIncludes', 'systemExcludes', 'sdkIncludes', 'sdkExcludes', 'forbiddenDiagnosticCodes']) {
      const fragments = child[field]
      if (fragments !== undefined
        && (!Array.isArray(fragments) || fragments.length === 0
          || fragments.some(fragment => typeof fragment !== 'string' || fragment === ''))) {
        throw new Error(`${value.id}.expect.childSession.${field} must be a non-empty array of literals`)
      }
    }
  }
  validateMachineBudget(value.expect.machineBudget, `${value.id}.expect.machineBudget`)
  validateRequestHeaderPolicy(value.expect.headerPolicy)
  validateRuntimeContextConfig(value.expect.runtimeContexts)
  validateProgramWork(value.expect.programWork)
  validateGuardMismatchEdits(value.expect.guardMismatchEdits)
  if (value.expect.editTransports !== undefined) {
    validateEditTransports(value.expect.editTransports, `${value.id}.expect.editTransports`, {
      allowTemplates: true,
    })
  }
  if (value.expect.requiredSourceCellSequence !== undefined) {
    if (!Array.isArray(value.expect.requiredSourceCellSequence)
      || value.expect.requiredSourceCellSequence.length === 0
      || value.expect.requiredSourceCellSequence.some(group => group === null
        || typeof group !== 'object'
        || Array.isArray(group)
        || Object.keys(group).some(key => !['includes', 'excludes'].includes(key))
        || !Array.isArray(group.includes)
        || group.includes.length === 0
        || group.includes.some(fragment => typeof fragment !== 'string' || fragment === '')
        || (group.excludes !== undefined && (!Array.isArray(group.excludes)
          || group.excludes.some(fragment => typeof fragment !== 'string' || fragment === ''))))) {
      throw new Error(`${value.id}.expect.requiredSourceCellSequence must contain include/exclude groups`)
    }
  }
}

export function selectScenarioDescriptors(descriptors, selectedIds) {
  if (!Array.isArray(descriptors)) throw new Error('acceptance scenario file must contain an array')
  const ids = new Set()
  for (const descriptor of descriptors) assertScenarioDescriptor(descriptor, ids)
  const selected = selectedIds === undefined
    ? descriptors.filter(descriptor => descriptor.default)
    : selectedIds.map((id) => {
        const found = descriptors.find(descriptor => descriptor.id === id)
        if (found === undefined) throw new Error(`unknown acceptance scenario ${id}`)
        return found
      })
  if (selected.length === 0) throw new Error('expensive acceptance requires at least one scenario per run')
  return selected
}

async function prepareScenarios(scenarioFile, artifactRoot, selectedIds) {
  const descriptors = selectScenarioDescriptors(JSON.parse(await readFile(scenarioFile, 'utf8')), selectedIds)

  return await Promise.all(descriptors.map(async (descriptor) => {
    const scenarioRoot = join(artifactRoot, descriptor.id)
    await mkdir(scenarioRoot, { recursive: true })
    const nonce = randomUUID().replaceAll('-', '')
    const left = randomInt(10_000, 100_000)
    const right = randomInt(10_000, 100_000)
    const longLiteral = Array.from(
      { length: 32 }, (_, index) => `record-${String(index).padStart(3, '0')}`,
    ).join('|')
    const variables = {
      nonce,
      secret: `ptc-${nonce}`,
      binding: `probe_${nonce.slice(0, 12)}`,
      left,
      right,
      expectedSum: left + right,
      expectedProduct: left * right,
      longLiteral,
      expectedRepair: `${longLiteral.length}:${longLiteral.slice(-8)}`,
      expectedAdjustment: `adjusted:${longLiteral.length}:${longLiteral.slice(-8)}`,
      functionName: `iterate_${nonce.slice(0, 10)}`,
      className: `Iteration_${nonce.slice(0, 10)}`,
    }
    variables.completedSource = `const adjustmentSource = ${JSON.stringify(longLiteral)}\nreturn adjustmentSource.length`
    variables.adjustmentOld = 'return adjustmentSource.length'
    variables.adjustmentNew = 'return `adjusted:${adjustmentSource.length}:${adjustmentSource.slice(-8)}`'
    variables.adjustedSource = `${variables.completedSource.slice(0, -variables.adjustmentOld.length)}${variables.adjustmentNew}`
    variables.rejectedSource = `const repairSource = ${JSON.stringify(longLiteral)}\nreturn repairSource.length:`
    variables.repairOld = 'return repairSource.length:'
    variables.repairNew = 'return `${repairSource.length}:${repairSource.slice(-8)}`'
    variables.repairedSource = `${variables.rejectedSource.slice(0, -variables.repairOld.length)}${variables.repairNew}`
    variables.expectedChild = `${variables.secret}:${variables.secret.length}`
    if (descriptor.fixture !== undefined) {
      const name = renderTemplate(descriptor.fixture.name, variables)
      if (typeof name !== 'string' || name === '' || name !== name.split(/[\\/]/).at(-1)) {
        throw new Error(`${descriptor.id}: fixture name must be one file name`)
      }
      const fixturePath = join(scenarioRoot, name)
      const content = renderTemplate(descriptor.fixture.content, variables)
      await writeFile(fixturePath, content)
      variables.fixturePath = windowsPath(fixturePath)
      variables.fixturePathSource = JSON.stringify(variables.fixturePath)
      variables.fixtureSha256 = createHash('sha256').update(content).digest('hex')
    }
    const expect = renderTree(descriptor.expect, variables)
    if (expect.editTransports !== undefined) {
      validateEditTransports(expect.editTransports, `${descriptor.id}.expect.editTransports`)
    }
    return {
      ...descriptor,
      root: scenarioRoot,
      variant: descriptor.variant ?? 'acceptance',
      task: renderTemplate(descriptor.task, variables),
      phases: (descriptor.phases ?? []).map(phase => ({
        task: renderTemplate(phase.task, variables),
        variant: phase.variant ?? descriptor.variant ?? 'acceptance',
      })),
      expect,
    }
  }))
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function inspectLog(events, scenario, expectedRuntime) {
  const failures = []
  const warnings = []
  const expect = scenario.expect
  let bindingWorkflow
  if (expect.bindingWorkflow !== undefined) {
    bindingWorkflow = auditBindingWorkflow(events, expect.bindingWorkflow)
    failures.push(...bindingWorkflow.failures)
  }
  const allowedDiagnosticCodes = new Set(expect.allowedDiagnosticCodes ?? [])
  const forbiddenDiagnosticCodes = new Set(expect.forbiddenDiagnosticCodes ?? [])
  const headerAudit = auditRequestHeaders(events, expect.headerPolicy)
  const systemAudit = auditSystemPrompts(events, { allowedChanges: expect.systemChanges ?? 0 })
  const modelRequestAudit = auditModelRequests(events)
  const contextAudit = auditRuntimeContexts(events, expect.runtimeContexts)
  const facts = collectTrajectoryFacts(events, { compareUsageChunks: false })
  failures.push(...headerAudit.failures, ...systemAudit.failures, ...contextAudit.failures, ...facts.failures)
  const {
    calls, results, assistantTexts, finalAnswer, reasoningChars, usage, finalTurn, turnStartedAt, turnEndedAt, timeline,
  } = facts
  const requestHeaders = headerAudit.headers.map(item => item.header)
  const requestHeader = requestHeaders[0]
  const contextSources = contextAudit.sources.filter(source => expect.bindingWorkflow === undefined
    || source !== 'plugin:ptc-plus:instructions')
  const runtimeSnapshots = contextAudit.snapshots
  const header = events.find(event => event.type === 'session')
  const editAudit = auditEditCalls(events, timeline, expect.guardMismatchEdits)
  const programWork = auditProgramWork(timeline, expect.programWork)
  failures.push(...editAudit.failures, ...programWork.failures)

  for (const call of calls.values()) {
    if (!PTC_DIRECT_TOOLS.includes(call.name)) {
      failures.push('model-facing call is outside the declared PTC transport: ' + String(call.name))
      continue
    }
    if (call.name === 'run_code' && (typeof call.code !== 'string' || typeof call.description !== 'string')) {
      failures.push('run_code call ' + call.callId + ' lacks code or description')
      continue
    }
  }
  for (const result of [...results.values(), ...editAudit.derivedExecutions]) {
    if (result.journalStatus === undefined && !editAudit.rejectedCallIds.has(result.callId)) {
      failures.push('PTC transport result ' + result.callId + ' has no journal')
    }
    for (const nested of result.nestedCalls) {
      if (!nested.ok) warnings.push('handled nested error in ' + result.callId + ': ' + nested.global + '.' + nested.member + ': ' + nested.error)
    }
    if (result.outputChars > MAX_MODEL_RESULT_CHARS) {
      failures.push('capability result ' + result.callId + ' exceeds the ' + MAX_MODEL_RESULT_CHARS + '-character model-content budget (' + result.outputChars + ' chars)')
    }
    const expectedDiagnostic = result.diagnostics.some(diagnostic => diagnostic.severity === 'error'
      && allowedDiagnosticCodes.has(diagnostic.code))
    const expectedRejection = result.isError && expectedDiagnostic
      && (result.journal?.status === 'noop' || (result.kind === 'derived'
        && expect.allowedJournalStatuses?.includes(result.journalStatus)))
    if (result.isError && !expectedRejection) failures.push('tool result reports error for ' + result.callId)
    for (const diagnostic of result.diagnostics) {
      const rendered = diagnostic.severity + '[' + diagnostic.code + ']: ' + diagnostic.message
      warnings.push(rendered)
      if (forbiddenDiagnosticCodes.has(diagnostic.code)) {
        failures.push('forbidden PTC diagnostic: ' + rendered)
        continue
      }
      if (diagnostic.severity === 'error' && !allowedDiagnosticCodes.has(diagnostic.code)) {
        failures.push('blocking PTC diagnostic: ' + rendered)
      }
    }
  }

  const modelTools = Array.isArray(requestHeader?.tools) ? requestHeader.tools : []
  for (const [index, current] of requestHeaders.entries()) {
    const tools = Array.isArray(current?.tools) ? current.tools : []
    if (JSON.stringify(tools.map(tool => tool?.name)) !== JSON.stringify(PTC_DIRECT_TOOLS)) {
      failures.push('request ' + (index + 1) + ' model-visible tools are ' + (tools.map(tool => tool?.name).join(', ') || 'missing') + ' instead of ' + PTC_DIRECT_TOOLS.join(', '))
    }
    if (current?.config?.provider !== expectedRuntime.provider || current?.config?.model !== expectedRuntime.model) {
      failures.push('request ' + (index + 1) + ' model route is ' + (current?.config?.provider ?? 'missing') + '/' + (current?.config?.model ?? 'missing'))
    }
  }
  const system = systemAudit.system
  const expectedPersona = neutralPersona.replace('{{model}}', expectedRuntime.model)
  if (!system.startsWith(expectedPersona)) failures.push('system prompt does not start with the neutral acceptance persona')
  const declared = sdkDeclarations(system)
  for (const name of expect.sdkIncludes ?? []) {
    if (!declared.has(name)) failures.push('program SDK omits required tool ' + name)
  }
  for (const name of expect.sdkExcludes ?? []) {
    if (declared.has(name)) failures.push('program SDK declares forbidden tool ' + name)
  }
  for (const fragment of expect.systemIncludes ?? []) {
    if (!system.includes(fragment)) failures.push('system prompt omits required literal ' + JSON.stringify(fragment))
  }
  for (const fragment of expect.systemExcludes ?? []) {
    if (system.includes(fragment)) failures.push('system prompt contains forbidden literal ' + JSON.stringify(fragment))
  }
  if (contextSources.length === 0 || contextSources.some(source => !isRuntimeContextSource(source))) {
    failures.push('unexpected initial context sources: ' + (contextSources.join(', ') || '(none)'))
  }
  if (!hasToolsSdk(system, declared) || !/declare const capabilities:/.test(system)) {
    failures.push('program SDK omits tools or capabilities')
  }
  if (/declare const repl:/.test(system) || /declare const code:/.test(system)) {
    failures.push('program SDK eagerly expands advanced repl or code capabilities')
  }

  if (Array.isArray(expect.requiredDirectToolSequence)
    && JSON.stringify(timeline.map(call => call.name)) !== JSON.stringify(expect.requiredDirectToolSequence)) {
    failures.push('direct tool sequence is ' + (timeline.map(call => call.name).join(', ') || 'empty') + ' instead of ' + expect.requiredDirectToolSequence.join(', '))
  }
  if (expect.editTransports !== undefined) failures.push(...auditEditTransports(timeline, expect.editTransports))
  if (timeline.length < (expect.minCells ?? 1)) failures.push('only ' + timeline.length + ' cells; expected at least ' + expect.minCells)
  if (expect.maxCells !== undefined && timeline.length > expect.maxCells) {
    failures.push(timeline.length + ' cells exceed scenario maximum ' + expect.maxCells)
  }
  const statuses = [...timeline, ...editAudit.derivedExecutions].map(cell => cell.journalStatus).filter(status => status !== undefined)
  if (Array.isArray(expect.allowedJournalStatuses)) {
    for (const status of statuses) {
      if (!expect.allowedJournalStatuses.includes(status)) failures.push('journal status ' + status + ' is not allowed by scenario')
    }
  }
  for (const required of expect.requiredJournalStatuses ?? []) {
    if (!statuses.includes(required)) failures.push('scenario did not produce required journal status ' + required)
  }
  for (const description of expect.requiredCellDescriptions ?? []) {
    if (!timeline.some(cell => cell.description === description)) {
      failures.push('scenario did not produce a cell described as ' + JSON.stringify(description))
    }
  }
  let sourceSequenceCursor = 0
  let sourceOffset = 0
  for (const fragment of expect.requiredSourceSequence ?? []) {
    let index = -1
    let fragmentOffset = -1
    for (let candidate = sourceSequenceCursor; candidate < timeline.length; candidate += 1) {
      const code = timeline[candidate]?.code
      if (typeof code !== 'string') continue
      const offset = candidate === sourceSequenceCursor ? sourceOffset : 0
      const found = code.indexOf(fragment, offset)
      if (found >= 0) {
        index = candidate
        fragmentOffset = found
        break
      }
    }
    if (index < 0) {
      failures.push('required source fragment is missing after cell ' + sourceSequenceCursor + ': ' + JSON.stringify(fragment))
      break
    }
    sourceSequenceCursor = index
    sourceOffset = fragmentOffset + fragment.length
  }
  let sourceCellCursor = 0
  for (const group of expect.requiredSourceCellSequence ?? []) {
    const index = timeline.findIndex((cell, candidate) => candidate >= sourceCellCursor
      && typeof cell.code === 'string'
      && group.includes.every(fragment => cell.code.includes(fragment))
      && (group.excludes ?? []).every(fragment => !cell.code.includes(fragment)))
    if (index < 0) {
      failures.push('required source cell group is missing after cell ' + sourceCellCursor + ': ' + JSON.stringify(group))
      break
    }
    sourceCellCursor = index + 1
  }
  const nestedCalls = timeline.flatMap(cell => cell.nestedCalls ?? [])
  for (const required of expect.requiredCalls ?? []) {
    const callsForMember = nestedCalls.filter(call => call.global === required.global && call.member === required.member)
    const matching = callsForMember.filter(call => call.ok)
    if (matching.length < (required.min ?? 1)) {
      failures.push('only ' + matching.length + ' successful ' + required.global + '.' + required.member + ' calls; expected at least ' + (required.min ?? 1))
    }
    if (required.max !== undefined && callsForMember.length > required.max) {
      failures.push(callsForMember.length + ' ' + required.global + '.' + required.member + ' calls exceed scenario maximum ' + required.max)
    }
    for (const expected of required.valueIncludes ?? []) {
      if (!matching.some(call => valueContains(call.value, expected))) {
        failures.push(required.global + '.' + required.member + ' recorded value omits ' + JSON.stringify(expected))
      }
    }
  }
  let sequenceCursor = 0
  for (const required of expect.requiredCallSequence ?? []) {
    const index = nestedCalls.findIndex((call, candidate) => candidate >= sequenceCursor
      && call.ok && call.global === required.global && call.member === required.member)
    if (index < 0) {
      failures.push('required call sequence is missing ' + required.global + '.' + required.member)
      break
    }
    sequenceCursor = index + 1
  }
  if (typeof expect.continuityBinding === 'string') {
    const escaped = escapeRegExp(expect.continuityBinding)
    const declaration = new RegExp(`\\b(?:const|let|var)\\s+${escaped}\\b`)
    const reference = new RegExp(`\\b${escaped}\\b`)
    const declarationIndex = timeline.findIndex(cell => declaration.test(cell.code ?? ''))
    const reuseIndex = timeline.findIndex((cell, index) => index > declarationIndex
      && reference.test(cell.code ?? '') && !declaration.test(cell.code ?? ''))
    if (declarationIndex < 0 || reuseIndex < 0) failures.push('binding ' + expect.continuityBinding + ' was not declared then reused across cells')
    if (declarationIndex >= 0 && expect.declarationCellHasValue !== undefined
      && timeline[declarationIndex]?.completion?.hasValue !== expect.declarationCellHasValue) {
      failures.push('binding declaration cell completion hasValue is ' + String(timeline[declarationIndex]?.completion?.hasValue) + ' instead of ' + expect.declarationCellHasValue)
    }
  }
  const completionValues = [...timeline, ...editAudit.derivedExecutions]
    .filter(cell => cell.completion?.kind === 'return' && cell.completion.hasValue)
    .map(cell => cell.completion.value)
  for (const expected of expect.completionEqualsAny ?? []) {
    if (!completionValues.some(value => Object.is(value, expected))) {
      failures.push('decoded cell completions do not equal ' + JSON.stringify(expected))
    }
  }
  for (const expected of expect.completionIncludes ?? []) {
    if (!completionValues.some(value => valueContains(value, expected))) {
      failures.push('decoded cell completion omits ' + JSON.stringify(expected))
    }
  }
  if (finalTurn?.data?.reason?.kind !== 'completed') {
    failures.push('turn ended as ' + (finalTurn?.data?.reason?.kind ?? 'missing'))
  }
  if (header?.cwd !== expectedRuntime.cwd) failures.push('session cwd is ' + String(header?.cwd) + ' instead of ' + expectedRuntime.cwd)
  if (finalAnswer.trim() === '') failures.push('final answer is empty')
  for (const expected of expect.finalAnswerIncludes ?? []) {
    if (!finalAnswer.includes(expected)) failures.push('final answer omits expected value ' + JSON.stringify(expected))
  }

  const modelSources = timeline.filter(call => call.name === 'run_code' && typeof call.code === 'string')
    .map(call => call.code)
  const sourceCounts = new Map()
  for (const source of modelSources) sourceCounts.set(source.trim(), (sourceCounts.get(source.trim()) ?? 0) + 1)
  const machineMetrics = {
    modelRequests: modelRequestAudit.modelRequests,
    directCalls: calls.size,
    sourceChars: modelSources.reduce((total, source) => total + source.length, 0),
    repeatedSourceCalls: [...sourceCounts.values()].reduce((total, count) => total + Math.max(0, count - 1), 0),
    resultChars: [...results.values()].reduce((total, result) => total + result.outputChars, 0),
    assistantChars: assistantTexts.join('\n').length,
    tokenTraffic: facts.usageComplete === false ? null : Object.values(usage).reduce((total, value) => total + value, 0),
    runtimeContextChars: contextAudit.totalMessageChars,
  }
  if (expect.machineBudget !== undefined) {
    failures.push(...machineBudgetFailures(machineMetrics, expect.machineBudget, scenario.id))
  }

  return {
    scenario: { id: scenario.id, title: scenario.title, task: scenario.task },
    session: { id: header?.id, cwd: header?.cwd, createdAt: header?.createdAt },
    model: requestHeader?.config,
    prompt: {
      systemEvidence: systemAudit,
      chars: system.length,
      systemChanges: (systemAudit.changes ?? []).map(change => change.seq),
      modelTools: modelTools.map(tool => tool?.name),
      hasReplSdk: /declare const repl:/.test(system),
      hasToolsSdk: hasToolsSdk(system, declared),
      hasCapabilitiesSdk: /declare const capabilities:/.test(system),
      hasCodeSdk: /declare const code:/.test(system),
      runtimeSnapshots,
    },
    eventCount: events.length,
    modelRequests: modelRequestAudit.modelRequests,
    headerEpochs: headerAudit.headerEpochs,
    headerChanges: headerAudit.headerChanges,
    historyReplacements: headerAudit.historyReplacements,
    turnWallMs: turnStartedAt === undefined || turnEndedAt === undefined ? undefined : turnEndedAt - turnStartedAt,
    usage,
    usageComplete: facts.usageComplete,
    machineMetrics,
    programWork,
    toolCallCount: calls.size,
    toolResultCount: results.size,
    timeline,
    derivedExecutions: editAudit.derivedExecutions,
    finalAnswerChars: finalAnswer.length,
    reasoningChars,
    ...(bindingWorkflow === undefined ? {} : { bindingWorkflow }),
    diagnostics: [...new Set(warnings)],
    failures: [...new Set(failures)],
  }
}


export async function main(env = process.env) {
  const modelRuntime = requiredModelRuntime(env, 'DSH_PTC_ACCEPTANCE')
  const host = await preflightHeadlessHost(repoRoot, { env })
  const scratchParent = join(resolve(repoRoot, '..'), '.dsh-ptc-plus-acceptance')
  await mkdir(scratchParent, { recursive: true })
  const overlayRoot = await mkdtemp(join(scratchParent, 'config-'))
  return withOwnedPath(overlayRoot,
    () => runAcceptance(env, modelRuntime, host, overlayRoot))
}

async function runAcceptance(env, modelRuntime, host, overlayRoot) {
  const runId = `${new Date().toISOString().replaceAll(':', '').replaceAll('.', '-')}-${randomUUID().slice(0, 8)}`
  const artifactRoot = join(repoRoot, 'artifacts', 'expensive', runId)
  await mkdir(artifactRoot, { recursive: true })
  const runtime = {
    ...modelRuntime,
    profile: env.DSH_PTC_ACCEPTANCE_PROFILE || 'headless',
    toolsMode: HEADLESS_TOOLS_MODE,
    permissionMode: env.DSH_PTC_ACCEPTANCE_PERMISSION_MODE || 'danger-full-access',
    concurrency: positiveInteger(env.DSH_PTC_ACCEPTANCE_CONCURRENCY, 'DSH_PTC_ACCEPTANCE_CONCURRENCY', 3),
    wallMs: positiveInteger(env.DSH_PTC_ACCEPTANCE_WALL_MS, 'DSH_PTC_ACCEPTANCE_WALL_MS', 10 * 60 * 1000),
    dshVersion: host.dshVersion,
    dshCommand: host.dshCommand,
    nodeVersion: host.nodeVersion,
    nodeExecutable: host.nodeExecutable,
    dshEntry: host.dshEntry,
  }
  const scenarioFile = resolve(repoRoot, env.DSH_PTC_ACCEPTANCE_SCENARIO_FILE || defaultScenarioFile)
  const selectedIds = env.DSH_PTC_ACCEPTANCE_SCENARIOS === undefined
    ? undefined
    : env.DSH_PTC_ACCEPTANCE_SCENARIOS.split(',').map(value => value.trim()).filter(Boolean)
  const scenarios = await prepareScenarios(scenarioFile, artifactRoot, selectedIds)
  await writeFile(join(artifactRoot, 'manifest.json'), JSON.stringify({
    runtime,
    scenarioFile,
    selectedIds: scenarios.map(scenario => scenario.id),
    scenarios: scenarios.map(scenario => ({
      id: scenario.id,
      title: scenario.title,
      variant: scenario.variant,
      task: scenario.task,
      phases: scenario.phases,
      expect: scenario.expect,
    })),
  }, null, 2) + '\n')
  const enableFunctionClassRedeclarations = scenarios.some(
    scenario => scenario.id === 'function-class-redeclaration-iteration',
  )
  const variants = [
    {
      id: 'acceptance',
      patchOptions: { looseTopLevelFunctionClassRedeclarations: enableFunctionClassRedeclarations },
      expectations: { looseTopLevelFunctionClassRedeclarations: enableFunctionClassRedeclarations },
    },
    {
      id: 'managed',
      patchOptions: { ptcPlus: MANAGED_PTC_PLUS },
      expectations: { managed: true },
    },
    {
      id: 'managed-no-fs',
      patchOptions: { ptcPlus: MANAGED_PTC_PLUS, disabledModules: ['tool-fs'] },
      expectations: { managed: true, disabledModules: ['tool-fs'] },
    },
  ]
  const { overlays } = await prepareHeadlessConfigs({
    repoRoot,
    env,
    runtime,
    host,
    artifactRoot,
    overlayRoot,
    variants,
    validate: configs => {
      for (const variant of variants) {
        validateAcceptanceConfig(configs[variant.id], runtime, variant.expectations)
      }
      return true
    },
    label: 'acceptance',
    invoke: dshInvocation,
    resolveProvider: resolveHeadlessProvider,
    runProcess,
  })
  for (const scenario of scenarios) {
    for (const phase of [{ variant: scenario.variant }, ...scenario.phases]) {
      if (!Object.hasOwn(overlays, phase.variant)) {
        throw new Error(`acceptance scenario ${scenario.id} names unknown variant ${phase.variant}`)
      }
    }
  }
  if (env.DSH_PTC_ACCEPTANCE_CONFIG_ONLY === '1') {
    console.log(`expensive acceptance config preflight passed; artifacts: ${relative(repoRoot, artifactRoot)}`)
    return
  }
  await preflightKeylessVerify({ repoRoot, env, runtime, artifactRoot, label: 'expensive acceptance', runProcess })

  const sessionsRoot = host.sessionsRoot
  const executeScenario = async (scenario) => {
    const scenarioCwd = windowsPath(scenario.root)
    const phases = [{ task: scenario.task, variant: scenario.variant }, ...scenario.phases]
    const processResults = []
    let decoded = []
    let sessionId
    let phaseFailure
    for (const [index, phase] of phases.entries()) {
      const { process: processResult, decoded: runDecoded } = await runHeadlessTask({
        env,
        runtime,
        sessionsRoot,
        task: phase.task,
        cwd: scenario.root,
        overlay: overlays[phase.variant],
        ...(sessionId === undefined ? {} : { sessionId }),
        invoke: dshInvocation,
        runProcess,
      })
      await writeFile(join(scenario.root, `dsh.phase-${index + 1}.stdout.log`), processResult.stdout)
      await writeFile(join(scenario.root, `dsh.phase-${index + 1}.stderr.log`), processResult.stderr)
      processResults.push(processResult)
      decoded = runDecoded
      if (sessionId === undefined) {
        const created = runDecoded.filter(item => item.events !== undefined
          && item.events.some(event => event.type === 'session' && event.cwd === scenarioCwd)
          && sourceUserPrompts(item.events).includes(phase.task))
        if (created.length !== 1) {
          phaseFailure = `found ${created.length} matching session logs in phase 1; expected exactly one`
          break
        }
        sessionId = created[0].events.find(event => event.type === 'session')?.id
      }
    }
    const matches = sessionId === undefined ? [] : decoded.filter(item => item.events?.some(event => event.type === 'session' && event.id === sessionId))
    let report
    let logFile
    if (matches.length !== 1) {
      report = {
        scenario: { id: scenario.id, title: scenario.title, task: scenario.task },
        session: {}, model: {},
        prompt: {
          chars: 0,
          modelTools: [],
          hasReplSdk: false,
          hasToolsSdk: false,
          hasCapabilitiesSdk: false,
          hasCodeSdk: false,
          runtimeSnapshots: [],
        },
        eventCount: 0, toolCallCount: 0, toolResultCount: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, usageComplete: false, timeline: [], finalAnswerChars: 0,
        diagnostics: [], failures: [phaseFailure ?? `found ${matches.length} matching session logs; expected exactly one`],
      }
    } else {
      const match = matches[0]
      logFile = match.file
      await writeFile(join(scenario.root, 'session.jsonl'), match.text)
      report = inspectLog(match.events, scenario, { ...runtime, cwd: scenarioCwd })
      report.logFormat = {
        storedVersion: match.storedVersion,
        logicalVersion: match.events[0].version,
        inheritedEventCount: match.inheritedEventCount,
      }
      if (scenario.expect.childSession !== undefined) {
        const sessionEvent = match.events.find(event => event.type === 'session')
        const children = decoded.filter(item => item.events?.some(event => event.type === 'session' && event.parentSession === sessionEvent.id))
        if (children.length !== 1) {
          report.failures.push(`found ${children.length} delegated session logs; expected exactly one`)
        } else {
          const childScenario = {
            id: `${scenario.id}/child`,
            title: `${scenario.title} (delegated)`,
            task: '(delegated task)',
            expect: scenario.expect.childSession,
          }
          const child = inspectLog(children[0].events, childScenario, { ...runtime, cwd: scenarioCwd })
          await writeFile(join(scenario.root, 'child-session.jsonl'), children[0].text)
          await writeFile(join(scenario.root, 'child-analysis.json'), JSON.stringify(child, null, 2) + '\n')
          report.failures.push(...child.failures.map(failure => `delegated session: ${failure}`))
          report.childSession = {
            id: child.session?.id,
            toolCallCount: child.toolCallCount,
            usage: child.usage,
            diagnostics: child.diagnostics,
            failures: child.failures,
          }
        }
      }
    }
    for (const [index, processResult] of processResults.entries()) {
      const phase = phases.length === 1 ? '' : ` phase ${index + 1}`
      if (processResult.code !== 0) report.failures.push(`DSH process${phase} exited with ${processResult.code}`)
      if (processResult.timedOut) report.failures.push(`DSH process${phase} exceeded ${runtime.wallMs}ms wall timeout`)
      if (processResult.infrastructureError !== undefined) report.failures.push(`DSH process${phase} failed to start: ${processResult.infrastructureError}`)
    }
    report.failures = [...new Set(report.failures)]
    await writeFile(join(scenario.root, 'analysis.json'), JSON.stringify({ ...report, logFile }, null, 2) + '\n')
    await writeFile(join(scenario.root, 'analysis.md'), scenarioMarkdown(report))
    return { report, processCode: processResults.at(-1)?.code ?? 1 }
  }
  const scenarioResults = await runCanaryThenConcurrent(
    scenarios,
    runtime.concurrency,
    executeScenario,
    async (canary) => {
      await writeFile(join(artifactRoot, 'canary.json'), JSON.stringify(canary, null, 2) + '\n')
      if (canary.report.failures.length > 0) {
        throw new Error(`acceptance canary failed; see ${relative(repoRoot, scenarios[0].root)}/analysis.md`)
      }
    },
  )

  const usage = scenarioResults.reduce((total, { report }) => {
    for (const name of Object.keys(total)) total[name] += report.usage[name]
    return total
  }, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
  const usageComplete = scenarioResults.every(({ report }) => report.usageComplete !== false)
  if (!usageComplete) for (const name of Object.keys(usage)) usage[name] = null
  const summary = {
    runtime: {
      dshVersion: runtime.dshVersion,
      dshCommand: runtime.dshCommand,
      provider: runtime.provider,
      model: runtime.model,
      profile: runtime.profile,
      toolsMode: runtime.toolsMode,
      permissionMode: runtime.permissionMode,
      concurrency: runtime.concurrency,
    },
    usage,
    usageComplete,
    runtimeSnapshots: summarizeRuntimeSnapshots(
      scenarioResults.flatMap(({ report }) => report.prompt.runtimeSnapshots),
    ),
    scenarios: scenarioResults.map(({ report, processCode }) => ({
      id: report.scenario.id,
      processCode,
      toolCallCount: report.toolCallCount,
      statuses: report.timeline.map(cell => cell.journalStatus ?? 'missing'),
      failures: report.failures,
    })),
  }
  summary.failures = summary.scenarios.flatMap(item => item.failures.map(failure => `${item.id}: ${failure}`))
  await writeFile(join(artifactRoot, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  await writeFile(join(artifactRoot, 'summary.md'), summaryMarkdown(summary))
  if (summary.failures.length > 0) {
    console.error(`expensive acceptance failed; see ${relative(repoRoot, artifactRoot)}/summary.md`)
    process.exitCode = 1
  } else {
    console.log(`expensive acceptance passed; artifacts: ${relative(repoRoot, artifactRoot)}`)
  }
}

const invokedPath = process.argv[1] === undefined ? undefined : pathToFileURL(resolve(process.argv[1])).href
if (invokedPath === import.meta.url) {
  await main().catch((error) => {
    console.error(formatHeadlessError(error))
    process.exitCode = 1
  })
}
