import assert from 'node:assert/strict'
import test from 'node:test'
import { createExecutionSeam } from '../../internal/execution-seam-compat.js'
import { createRuntimeBridgeOwner } from '../../internal/runtime-bridge-owner.js'

test('output-block hosts render cell completions and restore their output contract', async () => {
  const seam = createExecutionSeam({ async run() { throw new Error('unexpected upstream execution') } }, 'codeRuntime')
  const output = {
    schema: { properties: { outputTruncated: {} } },
    render(_args, value) { return value.logs },
  }
  const originalSchema = output.schema
  const originalRender = output.render
  const definition = {
    name: 'run_code', output,
    async execute() {
      const result = await seam.provider.run({ program: 'console.log("hello"); return 42', bindings: [] })
      assert.deepEqual(result.output, [{ type: 'text', text: 'hello' }])
      return { logs: [] }
    },
  }
  const originalExecute = definition.execute
  const owner = createRuntimeBridgeOwner({
    seam, ctx: { tools: { get: () => definition } },
    sessionConfig: { userBindingsEnabled: false }, presentationGeneration: 'output-block-test',
    sessionId: agent => agent.id, toolSchemasForAgent: () => [],
  })
  const exec = { name: 'run_code', callId: 'output-block', agent: { id: 'output-block', session: { events: [] } }, definition }
  try {
    const result = await owner.handleExecute(exec, () => definition.execute({}, exec))
    assert.deepEqual(result, { logs: ['hello'], result: 42 })
    assert.deepEqual(output.render({}, result), ['hello\n42'])
    assert.deepEqual(output.render({}, { logs: ['plain'] }), ['plain'])
    assert.ok(Object.hasOwn(output.schema.properties, 'result'))
  } finally {
    await owner.dispose()
  }
  assert.equal(output.schema, originalSchema)
  assert.equal(output.render, originalRender)
  assert.equal(definition.execute, originalExecute)
})

test('an output projection that cannot be patched restores its schema', async () => {
  const seam = createExecutionSeam({ async run() {} }, 'codeRuntime')
  const schema = { properties: { outputTruncated: {} } }
  const output = { schema }
  Object.defineProperty(output, 'render', { value() {}, configurable: false, writable: false })
  const definition = { name: 'run_code', output }
  const owner = createRuntimeBridgeOwner({
    seam, ctx: { tools: { get: () => definition } },
    sessionConfig: { userBindingsEnabled: false }, presentationGeneration: 'output-rollback-test',
    sessionId: agent => agent.id, toolSchemasForAgent: () => [],
  })
  const exec = { name: 'run_code', callId: 'output-rollback', agent: { id: 'output-rollback' }, definition }
  try {
    await assert.rejects(owner.handleExecute(exec, () => {}), /cannot attach completion to output.render/)
    assert.equal(output.schema, schema)
  } finally {
    await owner.dispose()
  }
})

test('capability exploration reports an unavailable program inventory', async () => {
  const seam = createExecutionSeam({ async run() {} }, 'codeRuntime')
  const definition = { name: 'run_code', output: {} }
  const owner = createRuntimeBridgeOwner({
    seam, ctx: { tools: { get: () => definition } },
    sessionConfig: { userBindingsEnabled: false }, presentationGeneration: 'inventory-unavailable-test',
    sessionId: agent => agent.id, toolSchemasForAgent: () => [],
    programToolInventoryAvailable: () => false,
  })
  const exec = { name: 'run_code', callId: 'inventory-unavailable', agent: { id: 'inventory-unavailable', session: { events: [] } }, definition }
  try {
    const result = await owner.handleExecute(exec, () => seam.provider.run({ program: 'return capabilities.tree()', bindings: [] }))
    assert.match(result.error.message, /program tool definitions; capability exploration is unavailable/)
  } finally {
    await owner.dispose()
  }
})

test('capability exploration permits the default program inventory', async () => {
  const seam = createExecutionSeam({ async run() {} }, 'codeRuntime')
  const definition = { name: 'run_code', output: {} }
  const owner = createRuntimeBridgeOwner({
    seam, ctx: { tools: { get: () => definition } },
    sessionConfig: { userBindingsEnabled: false }, presentationGeneration: 'inventory-default-test',
    sessionId: agent => agent.id, toolSchemasForAgent: () => [],
  })
  const exec = { name: 'run_code', callId: 'inventory-default', agent: { id: 'inventory-default', session: { events: [] } }, definition }
  try {
    const result = await owner.handleExecute(exec, () => seam.provider.run({ program: 'return capabilities.tree()', bindings: [] }))
    assert.equal(result.error, undefined)
    assert.deepEqual(result.value.map(entry => entry.namespace), ['tools', 'repl', 'code'])
  } finally {
    await owner.dispose()
  }
})
