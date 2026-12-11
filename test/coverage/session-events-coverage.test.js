import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-session') {
      return { url: 'data:text/javascript,export%20const%20placeholder%20%3D%20true', shortCircuit: true }
    }
    if (specifier === '@deepseek-ai/dsh-session-store') {
      return { url: 'data:text/javascript,export%20const%20foldSurface%20%3D%20()%20%3D%3E%20%22fold%22%3B%20export%20const%20appendPluginRecord%20%3D%20()%20%3D%3E%20%22append%22', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
let adapter
try {
  adapter = await import('../../internal/session-events.js')
} finally {
  hooks.deregister()
}
const { advanceSessionSurface, readSessionLog, sessionEvents, sessionSourceMessages } = adapter

test('session event adapters use the store exports when the session package does not provide them', () => {
  assert.equal(adapter.foldSessionSurface(), 'fold')
  assert.equal(adapter.appendSessionPluginRecord(), 'append')
})

test('session event adapters validate history and reconstruct replaced surfaces', async () => {
  assert.equal(sessionEvents(null), undefined)
  assert.throws(() => sessionEvents({ events: null }), /legacy session.events/)
  assert.throws(() => sessionEvents({}), /sessionQuery observation/)
  assert.deepEqual(advanceSessionSurface([1, 2, 3], { seq: 4, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } }), [4, 3])
  assert.deepEqual(advanceSessionSurface([1], { seq: 2, surfaceOp: { op: 'replace', start: 2, end: 3 } }), [1])

  const event = { seq: 1, type: 'assistant/message', data: { message: { id: 'm' } } }
  assert.deepEqual([...sessionSourceMessages({ surface: { sourceMessages: [[1, 'source']] } }, [event], [1])], [[1, 'source']])
  assert.deepEqual([...sessionSourceMessages({ deriveMessages: () => [{ id: 'm' }] }, [event], [1])], [[1, { id: 'm' }]])
  assert.deepEqual([...sessionSourceMessages({ events: [event] }, [event], [1])], [[1, { id: 'm' }]])
  assert.equal(await readSessionLog(null), null)
  const legacy = { events: [] }
  assert.equal(await readSessionLog(legacy), legacy)
  await assert.rejects(readSessionLog({ id: 's' }), /observeSession is unavailable/)
  let disposed = false
  const observation = { events: null, [Symbol.dispose]() { disposed = true } }
  await assert.rejects(readSessionLog({ id: 's' }, { observeSession: async () => observation }), /did not publish events/)
  assert.equal(disposed, true)
})
