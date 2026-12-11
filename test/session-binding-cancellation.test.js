import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionRuntime } from '../internal/session-runtime.js'
import { orderedSurfaceSession, runRecordedCell } from './plugin-fixture.js'

test('program bindings receive a cell signal that expires after successful completion', async t => {
  const runtime = new SessionRuntime()
  t.after(() => runtime.dispose())
  let bindingSignal
  const result = await runRecordedCell(runtime, orderedSurfaceSession('binding-complete'), 'complete', {
    program: 'return await tools.value({ value: 42 })',
    bindings: [{ global: 'tools', functions: { value: async (args, signal) => {
      bindingSignal = signal
      assert.equal(signal.aborted, false)
      return args.value
    } } }],
  })
  assert.equal(result.value, 42)
  assert.equal(bindingSignal.aborted, true)
})

test('binding lease cleanup can synchronously cancel its request without settling a successful cell twice', async t => {
  const runtime = new SessionRuntime()
  t.after(() => runtime.dispose())
  const session = orderedSurfaceSession('binding-cancel-reentry')
  const controller = new AbortController()
  const result = await runRecordedCell(runtime, session, 'first', {
    program: 'var stored = await tools.value({}); return stored',
    signal: controller.signal,
    bindings: [{ global: 'tools', functions: { value: (_args, signal) => {
      signal.addEventListener('abort', () => controller.abort(new Error('child lease ended')), { once: true })
      return 42
    } } }],
  })
  assert.equal(result.value, 42)
  const journal = session.events.at(-1).data.meta.dshPtcPlus
  assert.equal(journal.calls.length, 1)
  assert.equal(journal.calls[0].ok, true)
  const continuation = await runRecordedCell(runtime, session, 'second', {
    program: 'return stored', bindings: [],
  })
  assert.equal(continuation.value, 42)
  assert.equal(continuation.error, undefined)
})

test('request cancellation and runtime disposal abort pending bindings and ignore their late completions', async t => {
  for (const termination of ['cancel', 'dispose', 'timeout']) {
    const runtime = new SessionRuntime({ maxWallMs: termination === 'timeout' ? 2000 : 10000 })
    t.after(() => runtime.dispose())
    const session = orderedSurfaceSession(`binding-${termination}`)
    const controller = new AbortController()
    let start
    let complete
    let bindingSignal
    const started = new Promise(resolve => { start = resolve })
    const pending = new Promise(resolve => { complete = resolve })
    const execution = runRecordedCell(runtime, session, termination, {
      program: 'return await tools.wait({})', signal: controller.signal,
      bindings: [{ global: 'tools', functions: { wait: (_args, signal) => {
        bindingSignal = signal
        start()
        return pending
      } } }],
    })
    await started
    const reason = new Error('Host request cancelled')
    if (termination === 'cancel') controller.abort(reason)
    if (termination === 'dispose') await runtime.dispose()
    const result = await execution
    assert.ok(result.error)
    assert.equal(bindingSignal.aborted, true)
    if (termination === 'cancel') assert.equal(bindingSignal.reason, reason)
    const recorded = JSON.stringify(session.events)
    complete(42)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(JSON.stringify(session.events), recorded)
  }
})
