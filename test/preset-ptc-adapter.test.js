import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import { createPresetPtcAdapter } from '../internal/preset-ptc-adapter.js'

const native = '@deepseek-ai/dsh-tool-registry-ptc'
const adapter = 'dsh-ptc-plus/ptc-root-adapter'

test('root adapter selects the Host placement and mounts the native registry', async () => {
  await import('../internal/host-tool-sdk.js')
  const registryModule = `
    export const Config = { marker: true }
    export class PtcToolRegistry {
      constructor(ctx, options) { this.options = options; ctx.registry = this }
      get(name) { if (name !== 'run_code') throw new Error('unexpected tool'); return {} }
      mountRoot() { return this.options }
    }
  `
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === native) return { url: `data:text/javascript,${encodeURIComponent(registryModule)}`, shortCircuit: true }
      return nextResolve(specifier, context)
    },
  })
  let root
  try {
    root = await import('../internal/ptc-root-adapter.js')
  } finally {
    hooks.deregister()
  }
  assert.deepEqual(root.Config, { marker: true })
  assert.equal(root.name, 'ptc-plus-tool-registry')
  assert.deepEqual(root.inject, ['tools', 'systemPrompt', 'ptcRuntime'])
  for (const [tools, placement] of [[{ setHosts() {} }, { host: 'bound' }], [{}, { environment: 'bound' }]]) {
    const config = { custom: true }
    const ctx = { tools, effect(callback) { this.effectCallback = callback } }
    root.apply(ctx, config)
    assert.deepEqual(ctx.registry.options, { name: 'run_code', ...placement, config })
    const effect = ctx.effectCallback()
    assert.deepEqual(effect.next().value, ctx.registry.options)
    assert.equal(effect.next().done, true)
  }
})

function fixture(t) {
  const ctx = new Context()
  const current = new Map()
  ctx.effect(() => ctx.provide('agentPresets', {
    register(config) {
      current.set(config.id, config)
      return () => current.delete(config.id)
    },
  }))
  t.after(() => ctx.fiber.dispose())
  return { ctx, current }
}

test('preset adaptation keeps initialization synchronous when the Host has no preset registry', async () => {
  const owner = createPresetPtcAdapter({
    on() { assert.fail('a Host without a preset registry must not install configuration hooks') },
  })
  assert.equal(owner.ready, undefined)
  await owner.dispose()
  await owner.dispose()
})

test('optional preset package absence keeps initialization synchronous while resolution failures propagate', async t => {
  const failure = Object.assign(new Error('preset package unavailable'), { code: 'MODULE_NOT_FOUND' })
  t.mock.module('node:module', {
    namedExports: {
      createRequire: () => ({ resolve() { throw failure } }),
    },
  })
  const { createPresetPtcAdapter } = await import('../internal/preset-ptc-adapter.js?optional-package-absence')
  const ctx = {
    registry: { get() { assert.fail('an absent optional package must not query preset declarations') } },
    on() { assert.fail('an absent optional package must not install configuration hooks') },
  }
  const owner = createPresetPtcAdapter(ctx)
  assert.equal(owner.ready, undefined)
  await owner.dispose()
  failure.code = 'ERR_PACKAGE_PATH_NOT_EXPORTED'
  assert.throws(() => createPresetPtcAdapter(ctx), error => error === failure)
})

test('preset adaptation preserves raw declarations and restores the active declaration on withdrawal', async t => {
  const { ctx, current } = fixture(t)
  const raw = { id: 'ptc', plugins: [{ id: 'ptc-root', name: native, disabled: false, config: { custom: 1 } }] }
  const fiber = ctx.plugin(AgentPreset, raw)
  await fiber.await()
  assert.equal(current.get('ptc').plugins[0].name, native)
  const owner = createPresetPtcAdapter(ctx)
  await owner.ready
  assert.equal(current.get('ptc').plugins[0].name, adapter)
  assert.equal(fiber.rawConfig, raw)
  assert.equal(raw.plugins[0].name, native)
  assert.deepEqual(current.get('ptc').plugins[0], { ...raw.plugins[0], name: adapter })
  fiber.resolveConfig({ id: 'candidate', plugins: [{ name: native }] })
  assert.equal(current.get('ptc').id, 'ptc')
  await owner.dispose()
  assert.equal(current.get('ptc').plugins[0].name, native)
  const enabled = createPresetPtcAdapter(ctx)
  await enabled.ready
  assert.equal(current.get('ptc').plugins[0].name, adapter)
  await enabled.dispose()
})

test('preset adaptation covers later declarations and nested groups while retaining custom roots and expressions', async t => {
  const { ctx, current } = fixture(t)
  const owner = createPresetPtcAdapter(ctx)
  await owner.ready
  t.after(() => owner.dispose())
  const expression = { $expr: 'env.ENABLED' }
  const custom = { id: 'custom', name: 'custom-ptc-root', config: { nested: native } }
  const raw = { id: 'nested', plugins: [custom, {
    id: 'group', name: '@deepseek-ai/cordis-plugin-group', disabled: expression,
    config: [{ id: 'native', name: native, disabled: true, config: { name: 'run_code' } }],
  }] }
  const fiber = ctx.plugin(AgentPreset, raw)
  await fiber.await()
  assert.equal(current.get('nested').plugins[0], custom)
  assert.equal(current.get('nested').plugins[1].disabled, expression)
  assert.deepEqual(current.get('nested').plugins[1].config[0], {
    ...raw.plugins[1].config[0], name: adapter,
  })
  assert.equal(raw.plugins[1].config[0].name, native)
  await fiber.update({ id: 'nested', plugins: [custom] }, true)
  assert.equal(current.get('nested').plugins[0], custom)
  await owner.dispose()
  assert.equal(current.get('nested').plugins[0], custom)
})

test('disposing preset adaptation during initial loading or after declaration removal leaves no hook', async t => {
  const { ctx, current } = fixture(t)
  const early = createPresetPtcAdapter(ctx)
  await early.dispose()
  const fiber = ctx.plugin(AgentPreset, { id: 'ptc', plugins: [{ name: native }] })
  await fiber.await()
  assert.equal(current.get('ptc').plugins[0].name, native)
  const owner = createPresetPtcAdapter(ctx)
  await owner.ready
  await fiber.dispose()
  await owner.dispose()
  assert.equal(current.size, 0)
})

test('preset withdrawal restores other declarations after a restart failure and retries the failed declaration', async t => {
  const { ctx, current } = fixture(t)
  const first = ctx.plugin(AgentPreset, { id: 'first', plugins: [{ name: native }] })
  const second = ctx.plugin(AgentPreset, { id: 'second', plugins: [{ name: native }] })
  await Promise.all([first.await(), second.await()])
  const owner = createPresetPtcAdapter(ctx)
  await owner.ready
  const failure = new Error('preset restart failed')
  const restart = t.mock.method(first.ctx.fiber, 'restart', async () => { throw failure })
  await assert.rejects(owner.dispose(), error => {
    assert.deepEqual(error.errors, [failure])
    return true
  })
  assert.equal(current.get('second').plugins[0].name, native)
  assert.equal(current.get('first').plugins[0].name, adapter)
  restart.mock.restore()
  await owner.dispose()
  assert.equal(current.get('first').plugins[0].name, native)
})

test('preset withdrawal restores declarations copied by another public configuration transformer', async t => {
  for (const deep of [false, true]) {
    const { ctx, current } = fixture(t)
    const owner = createPresetPtcAdapter(ctx)
    await owner.ready
    const remove = ctx.on('internal/config', (fiber, next) => {
      const config = next()
      if (fiber.runtime.callback !== AgentPreset) return config
      return { ...(deep ? structuredClone(config) : config), description: 'transformed' }
    }, { global: true, prepend: true })
    const raw = { id: 'cloned', plugins: [{ name: '@deepseek-ai/cordis-plugin-group', config: [{ name: native }] }] }
    const fiber = ctx.plugin(AgentPreset, raw)
    await fiber.await()
    assert.equal(current.get('cloned').plugins[0].config[0].name, adapter)
    await owner.dispose()
    assert.equal(current.get('cloned').plugins[0].config[0].name, native)
    assert.equal(current.get('cloned').description, 'transformed')
    assert.equal(fiber.rawConfig, raw)
    remove()
  }
})

test('preset withdrawal respects custom source updates and explicit adapter declarations', async t => {
  const { ctx, current } = fixture(t)
  const owner = createPresetPtcAdapter(ctx)
  await owner.ready
  const fiber = ctx.plugin(AgentPreset, { id: 'updated', plugins: [{ name: native }] })
  await fiber.await()
  await fiber.update({ id: 'updated', plugins: [{ name: 'custom-root' }] }, true)
  fiber.resolveConfig({ id: 'candidate', plugins: [{ name: native }] })
  const restart = t.mock.method(fiber.ctx.fiber, 'restart')
  await owner.dispose()
  assert.equal(restart.mock.callCount(), 0)
  assert.equal(current.get('updated').plugins[0].name, 'custom-root')
  restart.mock.restore()

  const enabled = createPresetPtcAdapter(ctx)
  await enabled.ready
  await fiber.update({ id: 'updated', plugins: [{ name: native }] }, true)
  await fiber.update({ id: 'updated', plugins: [{ name: adapter }] }, true)
  await enabled.dispose()
  assert.equal(current.get('updated').plugins[0].name, adapter)
})
