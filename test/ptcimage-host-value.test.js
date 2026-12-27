import assert from 'node:assert/strict'
import test from 'node:test'
import { PtcImage, PtcInspectableValue } from '@deepseek-ai/dsh-ptc-runtime'
import { encodeValueAtBoundary } from '../internal/value-wire.js'
import { hostBindingImageBlocks, hostBindingValue } from '../internal/host-tool-sdk.js'
import { fixture } from './plugin-fixture.js'

const attachment = {
  attachmentId: 'sha256:0123456789abcdef',
  mediaType: 'image/jpeg',
  bytes: 265748,
  width: 1272,
  height: 2860,
  name: 'prep-initial.jpg',
}

test('hostBindingValue adapts a host-issued PtcImage to the PTC Value Graph V1 wire', () => {
  const image = new PtcImage('/tmp/prep-initial.jpg', attachment)
  const adapted = hostBindingValue(image)
  assert.notEqual(adapted, image)
  assert.equal(adapted.path, '/tmp/prep-initial.jpg')
  assert.equal(adapted.attachmentId, attachment.attachmentId)
  assert.equal(adapted.width, attachment.width)
  assert.equal(adapted.height, attachment.height)
  assert.doesNotThrow(() => encodeValueAtBoundary(adapted, {}, 'result'))
})

test('hostBindingImageBlocks returns the standard read_image envelope and image block', () => {
  const image = new PtcImage('/tmp/prep-initial.jpg', attachment)
  const blocks = hostBindingImageBlocks(image)
  assert.deepEqual(blocks, [{
    type: 'text',
    text: '<path>/tmp/prep-initial.jpg</path>\n<type>image</type>\n<content>\n'
      + 'image/jpeg image, 1272x2860 px, 265748 bytes\n</content>',
  }, { type: 'image', attachment }])

  const cyclic = { image }
  cyclic.self = cyclic
  assert.deepEqual(hostBindingImageBlocks(cyclic), blocks)
  assert.deepEqual(hostBindingImageBlocks({ a: 1 }), [])
  assert.deepEqual(hostBindingImageBlocks(new PtcInspectableValue({ a: 1 }, 'text')), [])
})

test('a successful host-issued PtcImage result reaches the run_code content as an image block', async (t) => {
  const state = fixture()
  t.after(() => state.dispose())
  const image = new PtcImage('/tmp/prep-initial.jpg', attachment)
  await state.runDurable('ptcimage-e2e-warm', 'return 1')
  const result = await state.runDurable('ptcimage-e2e', [
    'const img = await tools.read_image({ file_path: "/tmp/prep-initial.jpg" })',
    'inspect(img)',
  ].join('\n'), { read_image: async () => image }, { description: 'image e2e cell' })

  assert.equal(result.isError, false)
  assert.equal(result.content.some(block => block.type === 'image'
    && block.attachment.attachmentId === attachment.attachmentId), true)
  assert.equal(result.content.some(block => block.type === 'text'
    && block.text.includes('<path>/tmp/prep-initial.jpg</path>')), true)
})
