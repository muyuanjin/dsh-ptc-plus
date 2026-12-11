import assert from 'node:assert/strict'
import test from 'node:test'
import { chainOfEntries } from '../../internal/projection-retention.js'
import { JOURNAL_KEY, JOURNAL_VERSION } from '../../internal/session-journal.js'
import { LEGACY_USER_BINDING_TRANSFORM } from '../../internal/module-transform-contract.js'
import { encodeValue } from '../../internal/value-wire.js'
import { pathToHead, recoverJournal, validateRetentionSummary, verifyRetentionSummaryAgainstEvents } from '../../internal/session-journal-recovery.js'

test('a retention summary cannot also retain its call, settlement or timeline fact', () => {
  const entries = [{ callSeq: 1, resultSeq: 2, argumentsDigest: 'a'.repeat(64), resultIdentity: 'b'.repeat(64) }]
  const summary = { fromSeq: 2, toSeq: 2, count: 1, chainDigest: chainOfEntries(entries), entries }
  assert.equal(validateRetentionSummary({}, summary), summary)
  assert.throws(() => validateRetentionSummary({ executableCalls: { k1: {} } }, summary), /also names a retained call/)
  assert.throws(() => validateRetentionSummary({ settledResultsByEventSeq: { k3: [3, { call: { seq: 1 } }] } }, summary),
    /also names a retained settlement call/)
  assert.throws(() => validateRetentionSummary({ eventFacts: [{ event: { type: 'tool/call', seq: 1 } }] }, summary),
    /also names a retained timeline fact/)
  assert.throws(() => verifyRetentionSummaryAgainstEvents({}, []), /inconsistent PTC session-log projection retention summary/)
})

test('a call without retained arguments has no recoverable source', () => {
  const events = [
    { seq: 1, type: 'tool/call', data: { name: 'run_code', callId: 'missing-source', arguments: JSON.stringify({ code: 'return 1' }) } },
    { seq: 2, type: 'tool/result', sourceEventSeqs: [1], data: { meta: { [JOURNAL_KEY]: {
      version: JOURNAL_VERSION,
      languageSemantics: 'legacy-v1',
      moduleTransform: LEGACY_USER_BINDING_TRANSFORM,
      executionCwd: null,
      bindingPolicy: { variableRedeclarations: true, functionClassRedeclarations: false },
      rewritePolicy: { autoRewriteImports: true, autoStripExports: true, autoSplitRedeclarations: true },
      moduleSemantics: { defaultExportBinding: 'live-readonly', importExpressionBoundary: 'statement-safe' },
      userBindingsFingerprint: null,
      userBindingsReusePolicy: 'implementation-v1',
      userBindingsShadowPolicy: 'per-name',
      userBindingNames: [],
      status: 'durable',
      calls: [], operations: [], confirms: [], diagnostics: [],
      completion: { kind: 'return', hasValue: true, value: encodeValue(1) },
    } } } },
  ]
  const control = recoverJournal({ events })
  assert.equal(control.available, true, JSON.stringify(control.volatileSuffix))
  assert.deepEqual(pathToHead(control).map(node => node.code), ['return 1'])

  const damaged = structuredClone(events)
  delete damaged[0].data.arguments
  const history = recoverJournal({ events: damaged })
  assert.equal(history.available, false, JSON.stringify(history))
  assert.deepEqual(pathToHead(history), [])
  assert.equal(history.volatileSuffix[0].code, undefined)
  assert.match(history.volatileSuffix[0].reason, /missing source/)

  const later = structuredClone(events)
  later[0].seq = 3
  later[0].data.callId = 'later'
  later[1].seq = 4
  later[1].sourceEventSeqs = [3]
  const contracted = recoverJournal({ events: [...damaged, ...later] })
  assert.equal(contracted.available, false)
  assert.deepEqual(pathToHead(contracted), [])
})
