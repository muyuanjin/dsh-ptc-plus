import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { PtcImage, PtcInspectableValue } from '@deepseek-ai/dsh-ptc-runtime'

// A mounted PTC preset can retain the tool SDK across profile recomposition.
// Pin the named exports available to the replacement plugin at that URL in 0.5.11.
// Use the real implementations so the retained root and the new bridge share identity.
test('a live PTC preset retaining the previous tool SDK admits the new bridge and image replies', async t => {
  const sdk = new URL('../internal/host-tool-sdk.js', import.meta.url).href
  const hooks = registerHooks({
    load(url, context, next) {
      if (url !== sdk) return next(url, context)
      return { shortCircuit: true, format: 'module', source: `
        export {
          resolveHostExport, hostToolSdkPackage, jsonSchemaToTs, renderToolsSdk, ToolNotFoundError,
          mountHostPtcRoot, hostExecutionProgramAdmission, hasProgramToolInventory,
          hostProgramToolDefinitions, hostProgramToolDefinition, hostProgramToolSchemas,
          projectHostToolSchema, hostToolExecutor, usesToolRegistryRoots, hostTransportDefinition,
          hostTransportUnreadable, sessionExecutionAvailable, dispatchToolCall
        } from './host-tool-sdk.js?retained'
        import { PtcInspectableValue } from '@deepseek-ai/dsh-ptc-runtime'
        export const hostBindingValue = value => value instanceof PtcInspectableValue ? value.value : value
      ` }
    },
  })
  t.after(() => hooks.deregister())
  await import('../internal/ptc-root-adapter.js')
  const retained = await import(sdk)
  assert.equal(Object.hasOwn(retained, 'projectHostImage'), false)
  const { fixture } = await import('./plugin-fixture.js')
  const state = fixture()
  t.after(() => state.dispose())
  const attachment = { attachmentId: 'upgrade', mediaType: 'image/png', width: 16, height: 9, bytes: 50 }
  const read = await state.runDurable('upgrade', 'const img = await tools.read_image({}); return img.width', {
    read_image: async () => new PtcImage('/sample.png', attachment),
  })
  assert.equal(read.isError, false, read.error?.message)
  assert.equal(read.value, 16)
  const result = await state.runDurable('upgrade', 'inspect(img); return (await tools.info({})).height', {
    info: async () => new PtcInspectableValue({ height: 9 }, 'dimensions'),
  })
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(result.value, 9)
  assert.deepEqual(result.content.filter(block => block.type === 'image'), [{ type: 'image', attachment }])
})
