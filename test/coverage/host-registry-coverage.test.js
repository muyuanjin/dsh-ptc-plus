import assert from 'node:assert/strict'
import test from 'node:test'
import {
  hasProgramToolInventory, hostExecutionProgramAdmission, hostProgramToolDefinitions,
  hostProgramToolSchemas, mountHostPtcRoot,
} from '../../internal/host-tool-sdk.js'
import { toolSdkSchemas } from '../../internal/program-bindings.js'

test('program tool inventory follows the selected root and admitted tool step', () => {
  const tool = { name: 'search', description: 'Search', parameters: { type: 'object' }, output: { schema: { type: 'string' } } }
  const root = { name: 'run_code' }
  const step = { declarations: [root] }
  const registry = {
    get: () => root,
    mountRoot: () => 'mounted',
    declaredBy: candidate => candidate === step,
    bindings: (_scope, candidate) => candidate === step ? [tool] : [],
  }
  let effect
  mountHostPtcRoot({ effect(callback) { effect = callback() } }, registry)
  assert.equal(effect.next().value, 'mounted')
  const tools = { setRoot() {}, get: () => ({ origin: root }), getAll: () => [tool] }
  const admission = hostExecutionProgramAdmission(tools, { toolStep: step, definition: root })
  assert.equal(hasProgramToolInventory(tools, {}, admission), true)
  assert.deepEqual(hostProgramToolDefinitions(tools, {}, admission), [tool])
  assert.deepEqual(toolSdkSchemas(tools, {}, admission), [{
    name: 'search', description: 'Search', parameters: { type: 'object' }, output: { type: 'string' },
  }])
  assert.equal(hostProgramToolSchemas(tools, {}, admission)[0].name, 'search')
  assert.deepEqual(hostProgramToolDefinitions(tools, {}, { toolStep: { declarations: [root] } }), [])
  assert.deepEqual(hostProgramToolDefinitions(tools, {}), [])
  assert.deepEqual(hostProgramToolDefinitions({ setRoot() {}, get: () => undefined, getAll: () => [tool] }, {}), [tool])
  assert.equal(hostExecutionProgramAdmission(tools, {}), undefined)
  assert.equal(hostExecutionProgramAdmission({}, { definition: root }), undefined)
  const unavailable = { setRoot() {}, get() { throw Object.assign(new Error('unavailable'), { code: 'TOOL_REGISTRY_UNAVAILABLE' }) } }
  assert.equal(hasProgramToolInventory(unavailable, {}), false)
  assert.deepEqual(hostProgramToolSchemas(unavailable, {}), [])
  const failure = new Error('failure')
  assert.throws(() => hostProgramToolDefinitions({ setRoot() {}, get() { throw failure } }, {}), error => error === failure)
})
