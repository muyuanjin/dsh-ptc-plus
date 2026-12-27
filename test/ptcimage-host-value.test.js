import assert from 'node:assert/strict'
import test from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { PtcImage, PtcInspectableValue } from '@deepseek-ai/dsh-ptc-runtime'
import { createExecutionSeam } from '../internal/execution-seam-compat.js'
import { createRuntimeBridgeOwner } from '../internal/runtime-bridge-owner.js'
import { appendRunCodeEvents, fixture, orderedSurfaceSession } from './plugin-fixture.js'

const attachment = {
  attachmentId: 'sha256:0123456789abcdef',
  mediaType: 'image/jpeg',
  bytes: 265748,
  width: 1272,
  height: 2860,
  name: 'prep-initial.jpg',
}
const image = new PtcImage('/tmp/prep-initial.jpg', attachment)
const pictures = result => result.content.filter(block => block.type === 'image')

test('read_image and cua transfer metadata and only inspect selects a live image', async t => {
  const state = fixture()
  t.after(() => state.dispose())
  const tools = { read_image: async () => image, cua: async () => image }
  const run = code => state.runDurable('ptcimage', code, tools)
  await run('return 1')
  const read = await run('const img = await tools.read_image({ file_path: "/tmp/prep-initial.jpg" }); return img.width')
  assert.equal(read.isError, false, JSON.stringify(read.error))
  assert.equal(read.value, attachment.width)
  assert.deepEqual(pictures(read), [])
  assert.deepEqual(pictures(await run('inspect({ ...img })')), [])
  assert.deepEqual(pictures(await run('inspect(img)')), [{ type: 'image', attachment }])
  assert.deepEqual(pictures(await run('inspect(await tools.cua({}))')), [{ type: 'image', attachment }])
  assert.deepEqual(pictures(await run('return 1')), [])
})

test('nested host images preserve cycles and aliases through inspectable bindings', async t => {
  const state = fixture()
  t.after(() => state.dispose())
  const graph = { images: [image, image] }
  graph.self = graph
  await state.runDurable('nested-image', 'return 1')
  const result = await state.runDurable('nested-image', `
    const graph = await tools.scan({})
    inspect(graph.self.images[1])
    return graph.self === graph && graph.images[0] === graph.images[1]
  `, { scan: async () => new PtcInspectableValue(graph, 'scan') })
  assert.equal(result.isError, false, JSON.stringify(result.error))
  assert.equal(result.value, true)
  assert.deepEqual(pictures(result), [{ type: 'image', attachment }])
})

test('an image cannot bypass descriptor validation or array budgets', async t => {
  const state = fixture()
  t.after(() => state.dispose())
  let reads = 0
  const invalid = { image, get hidden() { reads += 1; return 1 } }
  const sparse = new Array(2 ** 32 - 1)
  sparse[0] = image
  for (const value of [invalid, sparse, { image, date: new Date() }]) {
    const result = await state.runDurable('invalid-image', 'inspect(await tools.scan({}))', { scan: async () => value })
    assert.equal(result.isError, true)
    assert.match(result.error.message, /could not be transferred/)
    assert.deepEqual(pictures(result), [])
  }
  assert.equal(reads, 0)
})

test('cold replay restores metadata without reissuing an image or dispatching the tool', async t => {
  const session = orderedSurfaceSession('image-replay')
  const first = fixture()
  t.after(() => first.dispose())
  const code = 'const photo = await tools.read_image({ file_path: "sample.png" })'
  let calls = 0
  const tools = { read_image: async () => { calls += 1; return image } }
  const recorded = await first.runDurable(session.id, code, tools, {
    session, callId: 'image-call', recordSession: 'deferred-result',
  })
  assert.equal(recorded.meta.dshPtcPlus.status, 'durable')
  appendRunCodeEvents(session.events, 'image-call', code, recorded)
  await first.dispose()
  const restored = fixture()
  t.after(() => restored.dispose())
  const result = await restored.runDurable(session.id, 'inspect(photo); return photo.height', tools, { session })
  assert.equal(result.isError, false, JSON.stringify(result.error))
  assert.equal(result.value, attachment.height)
  assert.deepEqual(pictures(result), [])
  assert.equal(calls, 1)
})

test('repeated image inspection consumes the cell output budget', async t => {
  const state = fixture({ maxOutputBytes: 1000 })
  t.after(() => state.dispose())
  const result = await state.runDurable('image-limit', `
    const photo = await tools.read_image({})
    for (let i = 0; i < 100; i++) inspect(photo)
  `, { read_image: async () => image })
  assert.equal(result.isError, true)
  assert.match(result.error.message, /output/i)
  assert.deepEqual(pictures(result), [])
})

test('inherited image descriptors cannot turn ordinary replies into images', async t => {
  const state = fixture()
  t.after(() => state.dispose())
  await state.runDurable('image-prototype', 'return 1')
  const result = await state.runDurable('image-prototype', `
    Object.defineProperty(Object.prototype, "images", {
      configurable: true,
      get() { throw new Error("inherited image metadata") }
    })
    try {
      const plain = await tools.scan({})
      inspect(plain)
      return plain.width
    } finally {
      delete Object.prototype.images
    }
  `, { scan: async () => ({ width: 32 }) })
  assert.equal(result.isError, false, JSON.stringify(result.error))
  assert.equal(result.value, 32)
  assert.deepEqual(pictures(result), [])
})

test('output-block hosts preserve selected images and respect a replaced result', async () => {
  const seam = createExecutionSeam({ async run() { throw new Error('unexpected upstream') } }, 'codeRuntime')
  const attachment = { attachmentId: 'gallery', mediaType: 'image/png', width: 4, height: 3, bytes: 20 }
  const picture = new PtcImage('/tmp/gallery.png', attachment)
  let hostValue
  let blocks
  let program = 'inspect("before", await tools.gallery({}), "after"); return 42'
  const definition = {
    name: 'run_code',
    output: { schema: { properties: { outputTruncated: {} } }, render: (_args, value) => value.logs },
    async execute() {
      const result = await seam.provider.run({
        program,
        bindings: [{ global: 'tools', functions: { gallery: async () => picture } }],
      })
      blocks = result.output
      hostValue = { logs: blocks.filter(block => block.type === 'text').map(block => block.text) }
      return hostValue
    },
    projectContent(_exec, result) {
      return isDeepStrictEqual(result.value, hostValue) ? blocks : result.content
    },
  }
  const owner = createRuntimeBridgeOwner({
    seam, ctx: { tools: { get: () => definition } },
    sessionConfig: { userBindingsEnabled: false }, presentationGeneration: 'image-output',
    sessionId: agent => agent.id, toolSchemasForAgent: () => [],
  })
  const exec = { name: 'run_code', callId: 'image-output', agent: { id: 'image-output', session: { events: [] } }, definition }
  try {
    const value = await owner.handleExecute(exec, () => definition.execute({}, exec))
    assert.deepEqual(value, { logs: ['before', 'after'], result: 42 })
    const settled = { isError: false, value, content: [] }
    assert.deepEqual(definition.projectContent(exec, settled), [
      { type: 'text', text: 'before' }, { type: 'image', attachment },
      { type: 'text', text: '\nafter' }, { type: 'text', text: '42' },
    ])
    // A policy can drop the completion, leaving a value equal to the Host's private original.
    program = 'inspect(await tools.gallery({})); return 42'
    const next = { ...exec, callId: 'removed-completion', agent: { id: 'replaced', session: { events: [] } } }
    const extended = await owner.handleExecute(next, () => definition.execute({}, next))
    assert.deepEqual(extended, { logs: [], result: 42 })
    assert.deepEqual(hostValue, { logs: [] })
    const replacement = [{ type: 'text', text: 'removed by policy' }]
    assert.deepEqual(definition.projectContent(next, {
      isError: false, value: { logs: [] }, content: replacement,
    }), replacement)
  } finally {
    await owner.dispose()
  }
})
