import { environmentResetMessage } from '../internal/runtime-messages.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendOnlySession, runRecordedCell, orderedSurfaceSession, appendRunCodeCall, appendRunCodeResult, fixture,
} from './plugin-fixture.js'
import { recoverJournal } from '../internal/session-journal-recovery.js'
import { isEnvironmentResetEvent } from '../internal/session-journal-schema.js'
import { SessionRuntime } from '../internal/session-runtime.js'

test('missing historical source contracts once and retains subsequent computation', async t => {
  const events = []
  const session = orderedSurfaceSession('missing-source-recovery', events)
  let sequence = 0
  const run = async (runtime, program) => {
    const callId = `cell-${++sequence}`
    const { callSeq } = appendRunCodeCall(events, callId, program)
    const execution = await runtime.runTentative({ id: session.id, session, callId }, { program, bindings: [] })
    runtime.finalize(execution.settlement, true)
    appendRunCodeResult(events, callId, callSeq, { meta: {
      dshPtcPlus: execution.settlement.journal,
      ...(execution.settlement.recoveryBoundaries === undefined ? {} : {
        dshPtcPlusRecoveryBoundaries: execution.settlement.recoveryBoundaries,
      }),
    } })
    return { callSeq, execution }
  }
  const cold = () => {
    const runtime = new SessionRuntime()
    t.after(() => runtime.dispose())
    return runtime
  }
  let runtime = cold()
  const stable = await run(runtime, 'const stable = 1')
  const missing = await run(runtime, 'const missing = 2')
  await runtime.dispose()
  delete events.find(event => event.seq === missing.callSeq).data.arguments

  runtime = cold()
  const continued = await run(runtime, 'const continued = 3; return [stable, typeof missing, continued]')
  assert.deepEqual(continued.execution.result.value, [1, 'undefined', 3])
  assert.equal(continued.execution.result.logs.filter(log => log.includes('PTC-R002')).length, 1)
  assert.deepEqual(continued.execution.settlement.recoveryBoundaries,
    [{ failedCallSeq: missing.callSeq, frontierCallSeq: stable.callSeq }])
  await runtime.dispose()

  runtime = cold()
  const recovered = await run(runtime, 'return [stable, typeof missing, continued]')
  assert.deepEqual(recovered.execution.result.value, [1, 'undefined', 3])
  assert.deepEqual(recovered.execution.result.logs, [])
  assert.equal(recovered.execution.settlement.recoveryBoundaries, undefined)
})

test('damaged reset metadata contracts once and preserves new computation across cold recovery', async t => {
  for (const version of [undefined, 2]) {
    const events = []
    const session = orderedSurfaceSession(`damaged-reset-${version}`, events)
    let effects = 0
    let sequence = 0
    const bindings = [{ global: 'tools', functions: { effect: async () => ++effects } }]
    const cold = () => {
      const runtime = new SessionRuntime()
      t.after(() => runtime.dispose())
      return runtime
    }
    const run = async (runtime, program, confirmed = true) => {
      const callId = `damaged-${++sequence}`
      const { callSeq } = appendRunCodeCall(events, callId, program)
      const execution = await runtime.runTentative({ id: session.id, session, callId }, { program, bindings })
      runtime.finalize(execution.settlement, confirmed)
      appendRunCodeResult(events, callId, callSeq, confirmed ? { meta: {
        dshPtcPlus: execution.settlement.journal,
        ...(execution.settlement.recoveryBoundaries === undefined ? {} : {
          dshPtcPlusRecoveryBoundaries: execution.settlement.recoveryBoundaries,
        }),
      } } : {})
      return execution
    }
    let runtime = cold()
    await run(runtime, 'let old = await tools.effect(); await repl.state({ action: "save", name: "old" })')
    await runtime.dispose()
    const message = structuredClone(environmentResetMessage())
    if (version === undefined) delete message.source.version
    else message.source.version = version
    const resetSeq = events.length
    events.push({ seq: resetSeq, type: 'user/message', data: message, surfaceOp: 'append' })
    runtime = cold()
    const unpublished = await run(runtime, 'let unpublished = 3; return unpublished', false)
    assert.equal(unpublished.result.value, 3)
    await runtime.dispose()
    runtime = cold()
    const fresh = await run(runtime, 'let fresh = await tools.effect(); return fresh')
    assert.equal(fresh.result.value, 2)
    assert.equal(fresh.result.logs.filter(log => log.includes('PTC-R002')).length, 1)
    assert.deepEqual(fresh.settlement.recoveryBoundaries, [{ failedResetSeq: resetSeq, frontierCallSeq: null }])
    await runtime.dispose()
    for (let restart = 0; restart < 2; restart++) {
      runtime = cold()
      const recovered = await run(runtime, 'return [typeof old, typeof unpublished, fresh, (await repl.state({ action: "list" })).names]')
      assert.deepEqual(recovered.result.value, ['undefined', 'undefined', 2, []])
      assert.equal(recovered.settlement.recoveryBoundaries, undefined)
      assert.deepEqual(recovered.result.logs, [])
      assert.equal(recoverJournal(session).available, true)
      await runtime.dispose()
    }
    const fork = orderedSurfaceSession(`${session.id}-fork`, JSON.parse(JSON.stringify(events)))
    const forkRuntime = cold()
    const forkCall = appendRunCodeCall(fork.events, 'fork-read', 'return fresh')
    const forked = await forkRuntime.runTentative({ id: fork.id, session: fork, callId: 'fork-read' },
      { program: 'return fresh', bindings })
    forkRuntime.finalize(forked.settlement, true)
    assert.equal(forked.result.value, 2)
    assert.equal(forked.settlement.recoveryBoundaries, undefined)
    assert.equal(forkCall.callSeq, fork.events.length - 1)
    assert.equal(effects, 2, 'cold recovery must not repeat old or new native effects')
  }
})

function childSession(id) {
  const session = appendOnlySession(id, [{ seq: 0, type: 'subagent/descriptor', data: { mode: 'continuable' } }])
  Object.assign(session.header, { origin: 'subagent', parentSession: 'owner' })
  return session
}

test('concurrent children isolate names and recover the oldest idle worker without repeating effects', async t => {
  const runtime = new SessionRuntime()
  t.after(() => runtime.dispose())
  const children = Array.from({ length: 6 }, (_, index) => childSession('child-' + index))
  let effects = 0
  const run = (index, call, program) => runRecordedCell(runtime, children[index], call, {
    program, bindings: [{ global: 'tools', functions: { effect: async () => { effects++; return index } } }],
  })
  await Promise.all(children.map(async (_, index) => {
    const result = await run(index, 'init', 'let x = await tools.effect(); return x')
    assert.equal(result.value, index)
  }))
  const active = runtime.kernels.get(children[5].id)
  for (const child of children.slice(0, 5)) await runtime.disposeAgent(child.id)
  assert.equal(runtime.kernels.size, 5)
  assert.equal(runtime.kernels.has(children[0].id), false)
  await runtime.disposeSession(children[0].id, children[0])
  assert.equal(await runtime.reserveContinuation(children[0]), false)
  assert.equal(await runtime.reserveContinuation(children[1]), true)
  await Promise.all(children.map(async (_, index) => {
    assert.equal((await run(index, 'next', 'return ++x')).value, index + 1)
  }))
  assert.equal(runtime.kernels.get(children[5].id), active)
  assert.equal(effects, 6)
})

test('idle expiration survives duplicate unload, failed cleanup and concurrent resumption', async t => {
  const runtime = new SessionRuntime()
  t.after(() => runtime.dispose())
  const session = childSession('timeout')
  const run = (call, program) => runRecordedCell(runtime, session, call, { program, bindings: [] })
  await run('first', 'let x = 7')
  const kernel = runtime.kernels.get(session.id)
  const dispose = kernel.dispose.bind(kernel)
  kernel.dispose = async () => { throw new Error('cleanup refused') }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await runtime.disposeAgent(session.id)
  t.mock.timers.tick(299999)
  await runtime.disposeSession(session.id, session)
  assert.equal(await runtime.reserveContinuation(session, AbortSignal.abort()), false)
  const readLog = runtime.readSessionLog
  runtime.readSessionLog = async () => { throw new Error('history unavailable') }
  assert.equal(await runtime.reserveContinuation(session), false)
  runtime.readSessionLog = readLog
  t.mock.timers.tick(1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await runtime.reserveContinuation(session), false)
  kernel.dispose = dispose
  assert.equal((await run('retry', 'return ++x')).value, 8)
  await runtime.disposeAgent(session.id)
  t.mock.timers.tick(300000)
  assert.equal((await run('resume', 'return ++x')).value, 9)
  const resumed = runtime.kernels.get(session.id)
  await runtime.disposeAgent(session.id)
  assert.equal(await runtime.reserveContinuation(session), true)
  t.mock.timers.tick(300000)
  assert.equal(resumed.disposed, false)
  await runtime.disposeAgent(session.id)
  t.mock.timers.tick(300000)
  await resumed.retiring
  assert.equal(resumed.disposed, true)
  assert.equal((await run('live', 'return x')).value, 9)
  t.mock.timers.tick(300000)
  assert.equal(runtime.kernels.get(session.id).disposed, false)
})

test('a resumed child checks the source of bindings installed by earlier cold recovery', async t => {
  const events = [{ seq: 0, type: 'subagent/descriptor', data: { mode: 'continuable' } }]
  const session = appendOnlySession('cold-child', events)
  Object.assign(session.header, { origin: 'subagent', parentSession: 'parent' })
  const writer = new SessionRuntime()
  t.after(() => writer.dispose())
  await runRecordedCell(writer, session, 'original', { program: 'const x = 42', bindings: [] })
  await writer.dispose()
  const original = events.find(event => event.type === 'assistant/message')
  const reader = new SessionRuntime()
  t.after(() => reader.dispose())
  const read = (callId, program) => runRecordedCell(reader, session, callId, { program, bindings: [] })
  assert.equal((await read('recover', 'return x')).value, 42)
  await reader.disposeAgent(session.id)
  const surface = session.surface
  session.surface = { get nodes() { return surface.nodes.filter(seq => seq !== original.seq) }, replaceGeneration: 1 }
  assert.equal((await read('resume', 'return typeof x')).value, 'undefined')
})

test('dispose waits for every kernel and preserves all failures', async () => {
  const runtime = new SessionRuntime()
  const first = new Error('first kernel disposal failed')
  const second = new Error('second kernel disposal failed')
  let releaseSecond
  const secondGate = new Promise(resolve => { releaseSecond = resolve })
  runtime.kernels.set('ok', { async dispose() {} })
  runtime.kernels.set('first', { async dispose() { throw first } })
  runtime.kernels.set('second', { async dispose() { await secondGate; throw second } })

  let settled = false
  const disposal = runtime.dispose().then(
    () => { settled = true },
    error => { settled = true; return error },
  )
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  assert.equal(runtime.kernels.has('ok'), false)
  assert.equal(runtime.kernels.has('first'), true)
  assert.equal(runtime.kernels.has('second'), true)

  releaseSecond()
  const error = await disposal
  assert.ok(error instanceof AggregateError)
  assert.deepEqual(error.errors, [first, second])
  assert.equal(runtime.kernels.has('first'), true)
  assert.equal(runtime.kernels.has('second'), true)
})

test('Host reset clears bindings and checkpoints across cold recovery without repeating effects', async t => {
  const runtime = new SessionRuntime()
  t.after(() => runtime.dispose())
  const session = appendOnlySession('host-reset')
  let sequence = 0
  let effects = 0
  const bindings = [{ global: 'tools', functions: { effect: async () => ++effects } }]
  const run = (target, program) => runRecordedCell(target, session, `reset-${++sequence}`, { program, bindings })
  assert.equal((await run(runtime, 'let oldValue = await tools.effect(); await repl.state({ action: "save", name: "old" }); return oldValue')).value, 1)
  await runtime.resetEnvironment(session)
  assert.equal(session.events.filter(isEnvironmentResetEvent).length, 1)
  assert.equal(recoverJournal(session).nodes.length, 0)
  assert.equal((await run(runtime, 'return typeof oldValue')).value, 'undefined')
  assert.deepEqual((await run(runtime, 'return await repl.state({ action: "list" })')).value.names, [])
  assert.equal((await run(runtime, 'let newValue = 7; return newValue')).value, 7)
  await runtime.disposeAgent(session.id)
  const cold = new SessionRuntime()
  t.after(() => cold.dispose())
  assert.deepEqual((await run(cold, 'return [typeof oldValue, newValue]')).value, ['undefined', 7])
  assert.equal(effects, 1)
})

test('ordinary Agent disposal retains proven session computation', async t => {
  const runtime = new SessionRuntime()
  t.after(() => runtime.dispose())
  const session = appendOnlySession('agent-dispose-recovery')
  assert.equal((await runRecordedCell(runtime, session, 'before', { program: 'let kept = 42', bindings: [] })).error, undefined)
  await runtime.disposeAgent(session.id)
  assert.equal((await runRecordedCell(runtime, session, 'after', { program: 'return kept', bindings: [] })).value, 42)
  assert.equal(session.events.some(isEnvironmentResetEvent), false)
})

test('Host reset reports cleanup and journal failures and permits retry', async () => {
  const runtime = new SessionRuntime()
  const events = []
  let appendFailure = true
  const session = { id: 'reset-failure', append(type, data) {
    if (appendFailure) throw new Error('append failed')
    events.push({ type, data })
  } }
  let cleanupFailure = true
  runtime.kernels.set(session.id, { async dispose() { if (cleanupFailure) throw new Error('cleanup failed') } })
  await assert.rejects(runtime.resetEnvironment(session), /cleanup failed/)
  assert.equal(runtime.kernels.has(session.id), true)
  assert.equal(events.length, 0)
  cleanupFailure = false
  await assert.rejects(runtime.resetEnvironment(session), /append failed/)
  assert.equal(events.length, 0)
  appendFailure = false
  await runtime.resetEnvironment(session)
  assert.equal(events.length, 1)
  assert.equal(isEnvironmentResetEvent(events[0]), true)
  assert.equal(events[0].data.content[0].text, environmentResetMessage().content[0].text)
  await runtime.dispose()
})


test('Host reset without a public append API preserves the live computation', async t => {
  const runtime = new SessionRuntime()
  t.after(() => runtime.dispose())
  const session = appendOnlySession('reset-missing-append')
  await runRecordedCell(runtime, session, 'before', { program: 'let kept = 42', bindings: [] })
  const kernel = runtime.kernels.get(session.id)
  const eventCount = session.events.length
  for (const invalid of [undefined, { id: session.id }, { id: session.id, append: true }]) {
    await assert.rejects(runtime.resetEnvironment(invalid), {
      name: 'TypeError', message: 'ptc-plus: environment reset requires the public session append API',
    })
    assert.equal(runtime.kernels.get(session.id), kernel)
    assert.equal(session.events.length, eventCount)
  }
  assert.equal((await runRecordedCell(runtime, session, 'after', { program: 'return kept', bindings: [] })).value, 42)
})


test('public provider release clears live bindings and records the Host environment reset', async t => {
  const state = fixture()
  t.after(() => state.dispose())
  const session = appendOnlySession('provider-reset')
  await state.run(session.id, 'let kept = 42', {}, { session })
  await state.runtime.release({ id: session.id, session })
  assert.equal(session.events.filter(isEnvironmentResetEvent).length, 1)
  assert.equal((await state.run(session.id, 'return typeof kept', {}, { session })).value, 'undefined')
})

test('a continuable child releases its parked worker on reset, parent disposal or hidden source', async t => {
  for (const boundary of ['reset', 'parent', 'hidden']) {
    const runtime = new SessionRuntime()
    t.after(() => runtime.dispose())
    const events = [{ seq: 0, type: 'subagent/descriptor', data: { mode: 'continuable' } }]
    const session = appendOnlySession('child', events)
    Object.assign(session.header, { origin: 'subagent', parentSession: 'parent' })
    const run = (callId, program) => runRecordedCell(runtime, session, callId, { program, bindings: [] })
    assert.equal((await run('first', 'Date.now(); const retained = () => 42')).error, undefined)
    const kernel = runtime.kernels.get(session.id)
    await runtime.disposeAgent(session.id)
    await runtime.disposeSession(session.id)
    assert.equal(kernel.disposed, false)
    assert.equal(await runtime.reserveContinuation(session), true)
    if (boundary === 'parent') await runtime.disposeSession('parent')
    if (boundary === 'reset') await runtime.resetEnvironment(session)
    if (boundary === 'hidden') {
      const nodes = session.surface.nodes.filter(seq => events[seq].type !== 'assistant/message')
      session.surface = { nodes, replaceGeneration: 1 }
    } else {
      assert.equal(runtime.kernels.has(session.id), false)
    }
    assert.equal(await runtime.reserveContinuation(session), false)
    assert.equal((await run('second', 'return typeof retained')).value, 'undefined', boundary)
    assert.equal(kernel.disposed, true)
  }
})
