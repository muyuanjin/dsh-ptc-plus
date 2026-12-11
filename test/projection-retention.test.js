// A cluster outside the payload window keeps its identity, observation and result,
// and loses only its argument text: digests replace it. Folding into the interval
// summary happens only past the configured cluster cap, so the payload window here
// is small and the folding cases configure a small cap explicitly.
process.env.DSH_PTC_RETENTION_RUNS = '8'
process.env.DSH_PTC_RETENTION_BYTES = '1048576'

const { test } = await import('node:test')
const assert = (await import('node:assert/strict')).default
const { advanceSessionTimeline, createSessionTimelineState, validateRetentionSummary, visibleExecutableCallSeqs,
  verifyRetentionSummaryAgainstEvents, refoldEditableSettlement, digestJournalArguments,
  validateSessionTimelineState, withFullRetention, factDigest } =
  await import('../internal/session-journal-recovery.js')
const { chainOfEntries, configureRetention, digestOf, extendSummary } = await import('../internal/projection-retention.js')
const { createSessionLogProjection } = await import('../internal/session-log-view.js')
const { environmentResetMessage, PTC_BINDING_CATALOG, runtimeBindingCatalogMessage, runtimeNoticeMessage } =
  await import('../internal/runtime-messages.js')
const { JOURNAL_KEY, JOURNAL_VERSION } = await import('../internal/session-journal.js')
const { LEGACY_USER_BINDING_TRANSFORM } = await import('../internal/module-transform-contract.js')
const { IMPORT_BOUNDARY_JOURNAL_VERSION, LANGUAGE_SEMANTICS_JOURNAL_VERSION,
  PER_NAME_USER_BINDINGS_JOURNAL_VERSION, POST_EDIT_KEY, SETTLEMENT_PROOF_KEY } = await import('../internal/session-journal-schema.js')

// A journal that the normalizer accepts at the current generation. A dropped or
// digested cluster is still validated against this shape, so the fixture must be
// as complete as a live one.
function journal(overrides = {}) {
  return {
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
    userBindingNames: ['noop', 'discarded'].includes(overrides.status) ? null : [],
    status: 'durable',
    calls: [],
    operations: [],
    confirms: [],
    diagnostics: [],
    completion: { kind: 'return', hasValue: false },
    ...(JOURNAL_VERSION >= IMPORT_BOUNDARY_JOURNAL_VERSION ? {} : {}),
    ...(JOURNAL_VERSION >= PER_NAME_USER_BINDINGS_JOURNAL_VERSION ? {} : {}),
    ...(JOURNAL_VERSION >= LANGUAGE_SEMANTICS_JOURNAL_VERSION ? {} : {}),
    ...overrides,
  }
}

let seq = 0
const next = () => {
  seq += 1
  return seq
}
function call(code, callId) {
  return { seq: next(), type: 'tool/call', data: {
    turn: 1, step: 1, name: 'run_code', callId, arguments: JSON.stringify({ code, description: 'probe' }),
  } }
}
function result(callId) {
  return { seq: next(), type: 'tool/result', data: {
    callId, isError: false,
    message: { role: 'tool', source: { callId }, content: [{ type: 'text', text: 'ok' }] },
    meta: { [JOURNAL_KEY]: journal() },
  } }
}

let lastHistory = []
function fold(events) {
  let state = createSessionTimelineState()
  // The turn header leads the history and owns the lowest sequence, so a fold that
  // stops at a given seq still sees it.
  const history = [{ seq: 0, type: 'turn/start', data: {} }, ...events]
  for (const event of history) state = advanceSessionTimeline(state, event)
  lastHistory = history
  return state
}

// The digest-in-place policy is observable only while the cluster cap is above the
// payload window: with the shipped default the two coincide and everything past the
// window folds into the summary. These cases raise the cap on purpose.
function withClusterCap(cap, body) {
  configureRetention({ retentionClusters: cap })
  try {
    return body()
  } finally {
    configureRetention({})
  }
}

const settlementList = state => Object.values(state.settledResultsByEventSeq).map(pair => pair[1])
const executableList = state => Object.values(state.executableCalls).map(pair => pair[1])
const resultList = state => Object.values(state.results).map(pair => pair[1])

test('checkpoint restore preserves the last successful run after its settlement is folded', () => {
  const projection = createSessionLogProjection()
  const submitted = call('return 42', 'success-before-fold')
  const successful = result('success-before-fold')
  const events = [{ seq: 0, type: 'turn/start', data: {} }, submitted, successful]
  // Use timeline positions distinct from event sequences to exercise the position
  // used by recovery tips independently of the summary's result-sequence range.
  for (let index = 0; index < 10; index += 1) {
    const id = `no-journal-${index}`
    events.push(call('throw new Error()', id))
    const settled = result(id)
    events.push({ ...settled, data: { ...settled.data, isError: true, meta: {} } })
  }
  const apply = (state, event, index) => projection.apply(state, event, index * 10)
  const checkpoint = events.reduce(apply, projection.init())
  assert.equal(checkpoint.timeline.lastSuccessfulRunIndex, 20)
  assert.ok(checkpoint.timeline.retentionSummary.entries.some(entry => entry.resultSeq === successful.seq))
  assert.ok(settlementList(checkpoint.timeline).every(settlement => settlement.publication?.journal === undefined))
  const stored = JSON.parse(JSON.stringify(checkpoint))
  const restored = projection.stateSchema.parse(stored)
  assert.equal(verifyRetentionSummaryAgainstEvents(restored.timeline.retentionSummary, events,
    (_event, index) => index * 10), restored.timeline.retentionSummary)
  assert.throws(() => verifyRetentionSummaryAgainstEvents(restored.timeline.retentionSummary, events), /retention summary/u)
  for (const lastSuccessfulRunIndex of [undefined, 0, 40, 200]) {
    const timeline = { ...stored.timeline, lastSuccessfulRunIndex }
    if (lastSuccessfulRunIndex === undefined) delete timeline.lastSuccessfulRunIndex
    assert.throws(() => projection.stateSchema.parse({ ...stored, timeline }), /checkpoint/u)
  }
  const name = 'tools:ptc-plus-tip/platform-command-failure/1'
  const notice = { seq: next(), type: 'user/message', surfaceOp: 'append',
    data: runtimeNoticeMessage({ name, text: 'Inspect the executable.' }) }
  const continued = apply(restored, notice, events.length)
  const full = withFullRetention(() => [...events, notice].reduce(apply, projection.init()))
  assert.deepEqual(continued.runtimeHistory, full.runtimeHistory)
  assert.equal(continued.runtimeHistory.tips['platform-command-failure'].unresolved, 1)
  assert.equal(continued.timeline.lastSuccessfulRunIndex, full.timeline.lastSuccessfulRunIndex)
})

test('the summary chain commits to result order when settlements are folded out of order', () => {
  const entry = resultSeq => ({ resultSeq, callSeq: resultSeq - 1, argumentsDigest: 'a'.repeat(64) })
  let summary = extendSummary(undefined, [entry(30), entry(10)])
  assert.deepEqual(summary.entries.map(record => record.resultSeq), [10, 30])
  assert.equal(summary.chainDigest, chainOfEntries(summary.entries))

  summary = extendSummary(summary, [entry(40), entry(20)])
  assert.deepEqual(summary.entries.map(record => record.resultSeq), [10, 20, 30, 40])
  assert.equal(summary.chainDigest, chainOfEntries(summary.entries))

  summary = extendSummary(summary, [entry(60), entry(50)])
  assert.deepEqual(summary.entries.map(record => record.resultSeq), [10, 20, 30, 40, 50, 60])
  assert.equal(summary.chainDigest, chainOfEntries(summary.entries))
})

test('an old settlement and its later prune clone fold together and the checkpoint restores', () => {
  const projection = createSessionLogProjection()
  const events = [{ seq: 0, type: 'turn/start', data: {} }]
  const addRun = id => {
    const submitted = call(`return ${events.length}`, id)
    const settled = result(id)
    events.push(submitted, settled)
    return { submitted, settled }
  }
  const { submitted, settled } = addRun('republication-original')
  for (let index = 0; index < 5; index += 1) addRun(`before-clone-${index}`)
  events.push({ seq: next(), type: 'compaction/prune', data: { shadowedSeqs: [settled.seq] } })
  const clone = { ...settled, seq: next(), sourceEventSeqs: [settled.seq],
    surfaceOp: { op: 'replace', startSeq: settled.seq, endSeq: settled.seq } }
  events.push(clone)
  let checkpoint = events.reduce((state, event) => projection.apply(state, event), projection.init())
  for (let index = 0; index < 4; index += 1) {
    addRun(`after-clone-${index}`)
    for (const event of events.slice(-2)) checkpoint = projection.apply(checkpoint, event)
    checkpoint = projection.stateSchema.parse(JSON.parse(JSON.stringify(checkpoint)))
  }

  const summary = checkpoint.timeline.retentionSummary
  assert.equal(summary.toSeq, clone.seq)
  assert.ok(summary.entries.some(entry => settled.seq < entry.resultSeq && entry.resultSeq < clone.seq),
    'a drop between the original and its clone is inserted into the chain')
  assert.deepEqual(summary.entries.filter(entry => entry.callSeq === submitted.seq).map(entry => entry.resultSeq),
    [settled.seq, clone.seq])
  assert.equal(summary.entries.find(entry => entry.resultSeq === clone.seq).successfulRunIndex, settled.seq)
  assert.ok(Object.values(checkpoint.timeline.settledResultsByEventSeq).some(([seq]) => seq < clone.seq),
    'the clone does not obscure retained settlements earlier in the log')
  assert.equal(verifyRetentionSummaryAgainstEvents(summary, events), summary)
  const lastSeq = events.at(-1).seq
  const phantom = extendSummary(summary, [{ callSeq: lastSeq + 1, resultSeq: lastSeq + 2, argumentsDigest: 'a'.repeat(64) }])
  assert.throws(() => projection.stateSchema.parse({ ...checkpoint,
    timeline: { ...checkpoint.timeline, retentionSummary: phantom } }), /retention summary/u)
  const unrelatedIndex = summary.entries.find(entry => entry.callSeq !== submitted.seq).successfulRunIndex
  const entries = summary.entries.map(entry => entry.resultSeq === clone.seq
    ? { ...entry, successfulRunIndex: unrelatedIndex } : entry)
  assert.throws(() => projection.stateSchema.parse({ ...checkpoint, timeline: { ...checkpoint.timeline,
    retentionSummary: { ...summary, entries, chainDigest: chainOfEntries(entries) } },
  }), /retention summary/u)

  const retainedCallSeq = checkpoint.timeline.latestRun.callSeq
  const unpaired = result('unpaired')
  const extended = projection.apply(checkpoint, unpaired)
  for (const callSeq of [retainedCallSeq, submitted.seq]) {
    const overlapping = extendSummary(summary, [{ callSeq, resultSeq: unpaired.seq,
      argumentsDigest: 'a'.repeat(64), successfulRunIndex: unpaired.seq }])
    assert.throws(() => projection.stateSchema.parse({ ...extended, timeline: { ...extended.timeline,
      retentionSummary: overlapping, lastSuccessfulRunIndex: unpaired.seq },
    }), /retention summary/u)
  }
})

test('a content-only replacement of a folded result keeps its publication and recovery frontier', () => {
  const projection = createSessionLogProjection()
  const submitted = call('return 42', 'folded-before-replacement')
  const settled = result(submitted.data.callId)
  const events = [{ seq: 0, type: 'turn/start', data: {} }, submitted, settled]
  for (let index = 0; index < 10; index += 1) {
    const id = `before-replacement-${index}`
    events.push(call('return 1', id), result(id))
  }
  const apply = (state, event) => projection.apply(state, event)
  const parse = state => projection.stateSchema.parse(JSON.parse(JSON.stringify(state)))
  const prefix = parse(events.reduce(apply, projection.init()))
  assert.ok(prefix.timeline.retentionSummary.entries.some(entry => entry.resultSeq === settled.seq))
  const prune = { seq: next(), type: 'compaction/prune', data: { shadowedSeqs: [settled.seq] } }
  const clone = { ...settled, seq: next(), sourceEventSeqs: [settled.seq],
    surfaceOp: { op: 'replace', startSeq: settled.seq, endSeq: settled.seq },
    data: { ...settled.data, message: { ...settled.data.message, content: [{ type: 'text', text: 'pruned' }] } } }
  const suffix = [prune, clone]
  const current = parse(suffix.reduce(apply, prefix))
  const full = withFullRetention(() => [...events, ...suffix].reduce(apply, projection.init()))
  assert.equal(current.timeline.unavailableResultSeq, full.timeline.unavailableResultSeq)
  assert.equal(current.timeline.lastSuccessfulRunIndex, full.timeline.lastSuccessfulRunIndex)
  assert.deepEqual(current.timeline.latestRun, full.timeline.latestRun)
  const summary = current.timeline.retentionSummary
  assert.deepEqual(summary.entries.find(entry => entry.resultSeq === clone.seq), {
    ...summary.entries.find(entry => entry.resultSeq === settled.seq), resultSeq: clone.seq,
  })
  assert.equal(verifyRetentionSummaryAgainstEvents(summary, [...events, ...suffix]), summary)

  const changed = { ...clone, data: { ...clone.data, isError: true } }
  const invalid = parse(apply(apply(prefix, prune), changed))
  assert.equal(invalid.timeline.unavailableResultSeq, settled.seq)
  assert.ok(invalid.timeline.retentionSummary.entries.every(entry => entry.resultSeq !== changed.seq))
})

test('folded native and unsuccessful REPL settlements cannot certify a successful run', () => {
  const projection = createSessionLogProjection()
  const events = [{ seq: 0, type: 'turn/start', data: {} }]
  const nativeId = 'folded-native'
  events.push({ seq: next(), type: 'tool/call', data: { name: 'read', callId: nativeId, arguments: '{}' } })
  const nativeResult = { seq: next(), type: 'tool/result', data: { message: { source: { callId: nativeId } } } }
  events.push(nativeResult)
  const failedId = 'folded-failure'
  events.push(call('throw new Error()', failedId))
  const failedResult = result(failedId)
  failedResult.data = { ...failedResult.data, isError: true, meta: {} }
  events.push(failedResult)
  for (let index = 0; index < 8; index += 1) {
    const id = `after-failure-${index}`
    events.push(call('throw new Error()', id))
    const failed = result(id)
    events.push({ ...failed, data: { ...failed.data, isError: true, meta: {} } })
  }
  const checkpoint = events.reduce((state, event) => projection.apply(state, event), projection.init())
  const parsed = projection.stateSchema.parse(JSON.parse(JSON.stringify(checkpoint)))
  assert.equal(parsed.timeline.lastSuccessfulRunIndex, undefined)
  const summary = parsed.timeline.retentionSummary
  for (const { seq } of [nativeResult, failedResult]) {
    assert.ok(summary.entries.some(entry => entry.resultSeq === seq))
    const entries = summary.entries.map(entry => entry.resultSeq === seq ? {
      ...entry, publicationIndex: seq, publicationObservedIndex: seq, successfulRunIndex: seq,
    } : entry)
    const retentionSummary = extendSummary(undefined, entries)
    const timeline = { ...parsed.timeline, retentionSummary, lastSuccessfulRunIndex: seq }
    assert.throws(() => projection.stateSchema.parse({ ...parsed, timeline }), /retention summary disagrees/u)
  }
})

test('an oversized successful cell restores its success position with an unavailable edit target', () => {
  const projection = createSessionLogProjection()
  const code = `return '${'x'.repeat(600 * 1024)}'`
  for (const prefixCount of [0, 10]) {
    const events = [{ seq: 0, type: 'turn/start', data: {} }]
    for (let index = 0; index < prefixCount; index += 1) {
      const id = `before-oversized-${index}`
      events.push(call(`return ${index}`, id), result(id))
    }
    const id = 'oversized-success'
    events.push(call(code, id), result(id))
    const checkpoint = events.reduce((state, event) => projection.apply(state, event), projection.init())
    const restored = projection.stateSchema.parse(JSON.parse(JSON.stringify(checkpoint)))
    assert.equal(restored.timeline.lastSuccessfulRunIndex, events.at(-1).seq)
    assert.equal(restored.timeline.compacted, prefixCount > 0)
    assert.equal(restored.timeline.hotCellDropped, true)
    assert.equal(restored.timeline.latestRun, undefined)
    assert.equal(restored.timeline.editableRun, undefined)
    let continued = restored
    const parse = state => projection.stateSchema.parse(JSON.parse(JSON.stringify(state)))
    for (let index = 0; index < 10; index += 1) {
      const callId = `native-after-oversized-${index}`
      continued = projection.apply(continued, { seq: next(), type: 'tool/call', data: { name: 'read', callId, arguments: '{}' } })
      assert.equal(parse(continued).timeline.hotCellDropped, true)
      continued = projection.apply(continued, { seq: next(), type: 'tool/result', data: { message: { source: { callId } } } })
      assert.equal(parse(continued).timeline.hotCellDropped, true)
    }
    assert.ok(continued.timeline.retentionSummary.entries.some(entry => entry.resultSeq === events.at(-1).seq))
    assert.equal(parse(projection.apply(continued, {
      seq: next(), type: 'user/message', data: environmentResetMessage(), surfaceOp: 'append',
    })).timeline.hotCellDropped, false)
    continued = projection.apply(continued, call('return 42', 'fitting-success'))
    continued = parse(projection.apply(continued, result('fitting-success')))
    assert.equal(continued.timeline.hotCellDropped, false)
    assert.equal(continued.timeline.editableRun.source, 'return 42')
  }
})

test('an oversized published edit keeps its success position and refolds the revised source', () => {
  const projection = createSessionLogProjection()
  const original = call('let original = 1', 'edit-original')
  const originalResult = result(original.data.callId)
  const editedCall = { seq: next(), type: 'tool/call',
    data: { name: 'edit_run_code', callId: 'oversized-edit', arguments: '{"edits":[]}' } }
  const editedResult = result(editedCall.data.callId)
  const code = `original = '${'x'.repeat(1024 * 1024)}'`
  editedResult.data.meta.dshPtcPlusEdit = { targetCallSeq: original.seq }
  editedResult.data.meta.dshPtcPlusDerivedRun = { code, description: 'edit' }
  const events = [{ seq: 0, type: 'turn/start', data: {} }, original, originalResult, editedCall, editedResult]
  const apply = (state, event) => projection.apply(state, event)
  const parse = state => projection.stateSchema.parse(JSON.parse(JSON.stringify(state)))
  const checkpoint = parse(events.reduce(apply, projection.init()))
  assert.ok(Buffer.byteLength(JSON.stringify(checkpoint)) < 1024 * 1024)
  assert.equal(checkpoint.timeline.hotCellDropped, true)
  assert.equal(checkpoint.timeline.lastSuccessfulRunIndex, editedResult.seq)
  assert.equal(checkpoint.timeline.latestRun, undefined)
  assert.equal(checkpoint.timeline.editableRun, undefined)
  const summary = checkpoint.timeline.retentionSummary
  assert.equal(verifyRetentionSummaryAgainstEvents(summary, events), summary)
  const refolded = refoldEditableSettlement(events, summary)
  assert.equal(refolded.mismatch, false)
  assert.equal(refolded.run?.source, code)
  const altered = structuredClone(editedResult)
  altered.data.meta.dshPtcPlusDerivedRun.code = code + ' + original'
  assert.equal(refoldEditableSettlement([...events.slice(0, -1), altered], summary).mismatch, true)
})

test('successive edits to an oversized nested revision keep the carrier, bounded checkpoint and visible source', async t => {
  const { appendOnlySession, fixture, ptcAgent, runNestedEditCell } = await import('./plugin-fixture.js')
  const session = appendOnlySession('oversized-nested-edit')
  session.append('turn/start', { turn: 1 })
  const agent = ptcAgent(session.id, session)
  const signal = new AbortController().signal
  const runtime = fixture()
  t.after(() => runtime.dispose())
  await runtime.assemble({ sections: [], contexts: [], variables: {}, tools: [runtime.runCodeDefinition] },
    { agent, scope: agent, signal })
  const original = 'let original = 1; return original'
  const setup = await runtime.runDurable(session.id, original, {}, { session, callId: 'before-nested-edit' })
  assert.equal(setup.value, 1)
  const replacement = `= (2 + 0 /*${'x'.repeat(350 * 1024)}*/)`
  const edit = await runNestedEditCell(runtime, { session, agent, signal, callId: 'large-nested-edit',
    code: `return await tools.edit_run_code({ edits: [{ old_string: "= 1", new_string: ${JSON.stringify(replacement)} }] })` })
  assert.equal(edit.receipt?.scheduled, true)
  const revised = original.replace('= 1', replacement)
  assert.equal(edit.result.meta.dshPtcPlusPostEdit?.meta.dshPtcPlusDerivedRun?.code, revised)

  const projection = createSessionLogProjection()
  const events = [...session.events]
  const checkpoint = events.reduce((state, event) => projection.apply(state, event), projection.init())
  const stored = JSON.stringify(checkpoint)
  assert.ok(Buffer.byteLength(stored) < 1024 * 1024)
  const restored = projection.stateSchema.parse(JSON.parse(stored))
  assert.equal(restored.timeline.hotCellDropped, true)
  assert.equal(restored.timeline.lastSuccessfulRunIndex, events.at(-1).seq)
  assert.equal(restored.timeline.latestRun, undefined)
  const summary = restored.timeline.retentionSummary
  assert.equal(verifyRetentionSummaryAgainstEvents(summary, events), summary)
  const refolded = refoldEditableSettlement(events, summary)
  assert.equal(refolded.mismatch, false)
  assert.equal(refolded.run?.source, revised)
  const carrier = summary.entries.find(entry => entry.resultSeq === events.at(-1).seq)
  assert.ok(carrier)
  const conflicting = extendSummary(undefined, summary.entries.map(entry => entry === carrier
    ? { ...entry, resultIdentity: 'c'.repeat(64) }
    : entry))
  assert.deepEqual(refoldEditableSettlement(events, conflicting), { run: undefined, mismatch: true })
  const revisionSeq = edit.result.meta.dshPtcPlusPostEdit.executionStartSeq
  assert.ok(visibleExecutableCallSeqs(session).has(revisionSeq))

  const next = await runNestedEditCell(runtime, { session, agent, signal, callId: 'edit-folded-revision',
    code: 'return await tools.edit_run_code({ edits: [{ old_string: "return original", new_string: "return original + 8" }] })' })
  assert.deepEqual(next.receipt, { accepted: true, scheduled: true, target_call_seq: revisionSeq })
  const nextRevisionSeq = next.result.meta.dshPtcPlusPostEdit.executionStartSeq
  const continued = session.events.slice(events.length).reduce((state, event) => projection.apply(state, event), restored)
  const continuedStored = JSON.stringify(continued)
  assert.ok(Buffer.byteLength(continuedStored) < 1024 * 1024)
  const continuedRestored = projection.stateSchema.parse(JSON.parse(continuedStored))
  assert.equal(continuedRestored.timeline.runSelectionIndex, session.events.at(-1).seq)
  assert.equal(continuedRestored.timeline.lastSuccessfulRunIndex, events.at(-1).seq)
  const continuedSummary = continuedRestored.timeline.retentionSummary
  assert.equal(continuedSummary.entries.at(-1).publicationNeedsLog, true)
  assert.equal(verifyRetentionSummaryAgainstEvents(continuedSummary, session.events), continuedSummary)
  const nextRefolded = refoldEditableSettlement(session.events, continuedSummary)
  assert.equal(nextRefolded.mismatch, false)
  assert.equal(nextRefolded.run?.callSeq, nextRevisionSeq)
  assert.equal(nextRefolded.run?.source, revised.replace('return original', 'return original + 8'))
  assert.ok(visibleExecutableCallSeqs(session).has(nextRevisionSeq))

  const third = await runNestedEditCell(runtime, { session, agent, signal, callId: 'edit-pending-revision',
    code: 'return await tools.edit_run_code({ edits: [{ old_string: "original + 8", new_string: "original + 9" }] })' })
  assert.deepEqual(third.receipt, { accepted: true, scheduled: true, target_call_seq: nextRevisionSeq })
})

test('an unexecuted nested edit refolds the outer cell only with its matching result identity', async t => {
  const { appendOnlySession, fixture, ptcAgent, runNestedEditCell } = await import('./plugin-fixture.js')
  const session = appendOnlySession('unexecuted-nested-edit')
  session.append('turn/start', { turn: 1 })
  const agent = ptcAgent(session.id, session)
  const signal = new AbortController().signal
  const runtime = fixture()
  t.after(() => runtime.dispose())
  await runtime.assemble({ sections: [], contexts: [], variables: {}, tools: [runtime.runCodeDefinition] },
    { agent, scope: agent, signal })
  assert.equal((await runtime.runDurable(session.id, 'return 1', {}, { session })).value, 1)
  const source = 'return await tools.edit_run_code({ edits: [{ old_string: "return 1", new_string: "return 2" }] })'
  const edit = await runNestedEditCell(runtime, { session, agent, signal, callId: 'unmeasured-revision', code: source })
  assert.equal(edit.receipt?.scheduled, true)

  // Keep the Host dispatch and receipt facts, with the persisted no-op settlement
  // for a revision whose utilization baseline was never established.
  const events = structuredClone(session.events)
  const carrierResult = events.at(-1)
  const postEdit = carrierResult.data.meta[POST_EDIT_KEY]
  const executionStart = events.find(event => event.seq === postEdit.executionStartSeq)
  const executionResult = events.find(event => event.type === 'tool/ptc-dispatch'
    && event.data.subCallId === executionStart.data.subCallId)
  const unmeasured = journal({ status: 'noop', completion: { kind: 'throw',
    error: { kind: 'budget-unavailable', message: 'did not answer utilization sampling' } } })
  for (const meta of [postEdit.meta, executionResult.data.meta]) {
    meta[JOURNAL_KEY] = unmeasured
    delete meta[SETTLEMENT_PROOF_KEY]
  }
  executionResult.data.isError = true
  for (let index = 0; index < 8; index += 1) {
    const callId = `after-unmeasured-${index}`
    events.push({ seq: events.length, type: 'tool/call', data: { name: 'read', callId, arguments: '{}' } },
      { seq: events.length + 1, type: 'tool/result', data: { message: { source: { callId } } } })
  }

  const projection = createSessionLogProjection()
  const fold = () => events.reduce((state, event) => projection.apply(state, event), projection.init())
  const full = withFullRetention(fold)
  assert.equal(full.timeline.results[`k${postEdit.rootCallSeq}`]?.[1]?.postEdit?.derived?.unexecuted, true)
  const checkpoint = withClusterCap(8, fold)
  const restored = projection.stateSchema.parse(JSON.parse(JSON.stringify(checkpoint)))
  assert.equal(restored.timeline.editableRun, undefined)
  const summary = restored.timeline.retentionSummary
  const carrier = summary.entries.find(entry => entry.resultSeq === carrierResult.seq)
  assert.equal(carrier?.callSeq, postEdit.rootCallSeq)
  assert.equal(verifyRetentionSummaryAgainstEvents(summary, events), summary)
  const refolded = refoldEditableSettlement(events, summary)
  assert.equal(refolded.mismatch, false)
  assert.equal(refolded.run?.callSeq, postEdit.rootCallSeq)
  assert.equal(refolded.run?.source, source)
  const conflicting = extendSummary(undefined, summary.entries.map(entry => entry === carrier
    ? { ...entry, resultIdentity: 'f'.repeat(64) }
    : entry))
  assert.deepEqual(refoldEditableSettlement(events, conflicting), { run: undefined, mismatch: true })
})

test('a nested edit refolds an oversized ordinary cell before any retention summary exists', async t => {
  const { appendOnlySession, fixture, ptcAgent, runNestedEditCell } = await import('./plugin-fixture.js')
  const session = appendOnlySession('edit-digested-ordinary-cell')
  session.append('turn/start', { turn: 1 })
  const agent = ptcAgent(session.id, session)
  const signal = new AbortController().signal
  const runtime = fixture()
  t.after(() => runtime.dispose())
  await runtime.assemble({ sections: [], contexts: [], variables: {}, tools: [runtime.runCodeDefinition] },
    { agent, scope: agent, signal })
  const setup = await runtime.runDurable(session.id, `return 1 /*${'x'.repeat(600 * 1024)}*/`, {},
    { session, callId: 'before-budget-digested-edit' })
  assert.equal(setup.value, 1)
  const targetCall = session.events.find(event => event.type === 'tool/call')
  const projection = createSessionLogProjection()
  const checkpoint = session.events.reduce((state, event) => projection.apply(state, event), projection.init())
  assert.equal(checkpoint.timeline.retentionSummary, null)
  assert.equal(checkpoint.timeline.editableRun, undefined)
  const edit = await runNestedEditCell(runtime, { session, agent, signal, callId: 'edit-digested-cell',
    code: 'return await tools.edit_run_code({ edits: [{ old_string: "return 1", new_string: "return 2" }] })' })
  assert.deepEqual(edit.receipt, { accepted: true, scheduled: true, target_call_seq: targetCall.seq })
})

test('aging a nested edit target preserves the verified revision and releases stale dispatch source', async t => {
  const { appendOnlySession, fixture, ptcAgent, runNestedEditCell } = await import('./plugin-fixture.js')
  const session = appendOnlySession('aged-nested-edit-target')
  session.append('turn/start', { turn: 1 })
  const agent = ptcAgent(session.id, session)
  const signal = new AbortController().signal
  const runtime = fixture()
  t.after(() => runtime.dispose())
  await runtime.assemble({ sections: [], contexts: [], variables: {}, tools: [runtime.runCodeDefinition] },
    { agent, scope: agent, signal })
  const setup = await runtime.runDurable(session.id, 'return 1', {}, { session, callId: 'before-aging' })
  assert.equal(setup.value, 1)
  const edit = await runNestedEditCell(runtime, { session, agent, signal, callId: 'aged-target-edit',
    code: 'return await tools.edit_run_code({ edits: [{ old_string: "return 1", new_string: "return 2" }] })' })
  const revision = edit.result.meta.dshPtcPlusPostEdit
  const publicationIndex = session.events.at(-1).seq
  const projection = createSessionLogProjection()
  let checkpoint = session.events.reduce((state, event) => projection.apply(state, event), projection.init())
  assert.equal(checkpoint.timeline.latestRun?.source, 'return 2')

  const firstNativeEvent = session.events.length
  for (let index = 0; index < 8; index += 1) {
    const callId = `unrelated-native-${index}`
    session.append('tool/call', { name: 'read', callId, arguments: '{}' })
    session.append('tool/result', { message: { source: { callId } } })
  }
  checkpoint = withClusterCap(8, () => session.events.slice(firstNativeEvent)
    .reduce((state, event) => projection.apply(state, event), checkpoint))
  const restored = projection.stateSchema.parse(JSON.parse(JSON.stringify(checkpoint)))
  const summary = restored.timeline.retentionSummary
  assert.equal(restored.timeline.runSelectionIndex, publicationIndex)
  assert.equal(restored.timeline.lastSuccessfulRunIndex, publicationIndex)
  assert.equal(restored.timeline.latestRun, undefined)
  assert.ok(!restored.timeline.eventFacts.some(fact => fact.event.seq === revision.startSeq))
  assert.equal(verifyRetentionSummaryAgainstEvents(summary, session.events), summary)
  assert.equal(refoldEditableSettlement(session.events, summary).run?.source, 'return 2')
})

test('folding an earlier edit preserves in-flight dispatches when the next turn reuses its root ID', async t => {
  const { appendOnlySession, fixture, ptcAgent, runNestedEditCell } = await import('./plugin-fixture.js')
  const session = appendOnlySession('reused-edit-root-while-folding')
  session.append('turn/start', { turn: 1 })
  const agent = ptcAgent(session.id, session)
  const signal = new AbortController().signal
  const runtime = fixture()
  t.after(() => runtime.dispose())
  await runtime.assemble({ sections: [], contexts: [], variables: {}, tools: [runtime.runCodeDefinition] },
    { agent, scope: agent, signal })
  const nativeSettlement = callId => {
    session.append('tool/call', { name: 'read', callId, arguments: '{}' })
    session.append('tool/result', { message: { source: { callId } } })
  }
  await runtime.runDurable(session.id, 'return 1', {}, { session, callId: 'first-target' })
  const first = await runNestedEditCell(runtime, { session, agent, signal, callId: 'reused-root',
    code: 'return await tools.edit_run_code({ edits: [{ old_string: "return 1", new_string: "return 2" }] })' })
  session.append('turn/end', { turn: 1 })
  session.append('turn/start', { turn: 2 })
  await runtime.runDurable(session.id, 'return 3', {}, { session, callId: 'second-target' })
  for (let index = 0; index < 5; index += 1) nativeSettlement(`between-roots-${index}`)
  const second = await runNestedEditCell(runtime, { session, agent, signal, callId: 'reused-root',
    code: 'return await tools.edit_run_code({ edits: [{ old_string: "return 3", new_string: "return 4" }] })',
    finalizeResult(result) {
      nativeSettlement('fold-while-second-root-is-open')
      return result
    },
  })
  const earlier = first.result.meta.dshPtcPlusPostEdit
  const later = second.result.meta.dshPtcPlusPostEdit
  const projection = createSessionLogProjection()
  const checkpoint = withClusterCap(8, () => session.events.reduce((state, event) => projection.apply(state, event), projection.init()))
  const restored = projection.stateSchema.parse(JSON.parse(JSON.stringify(checkpoint)))
  assert.ok(restored.timeline.retentionSummary.entries.some(record => record.callSeq === earlier.rootCallSeq))
  const facts = restored.timeline.eventFacts.map(fact => fact.event.seq)
  assert.ok(!facts.includes(earlier.executionStartSeq))
  assert.ok(facts.includes(later.executionStartSeq))
  assert.equal(restored.timeline.latestRun?.callSeq, later.executionStartSeq)
  assert.equal(restored.timeline.latestRun?.source, 'return 4')
})

test('a folded checkpoint cannot restore a replaced catalog to the ordered model surface', () => {
  const original = { seq: next(), type: 'user/message', surfaceOp: 'append',
    data: runtimeBindingCatalogMessage({ name: PTC_BINDING_CATALOG, text: 'declare function savedApi(): number' }) }
  const replacement = { seq: next(), type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
    data: { role: 'user', source: { kind: 'summary' }, content: [{ type: 'text', text: 'summary' }] } }
  const events = [original, replacement]
  for (let index = 0; index < 10; index += 1) {
    const id = `catalog-proof-${index}`
    events.push(call(`return ${index}`, id), result(id))
  }
  const projection = createSessionLogProjection()
  const checkpoint = withClusterCap(8, () => events.reduce((state, event) => projection.apply(state, event), projection.init()))
  assert.equal(checkpoint.timeline.compacted, true)
  const stored = JSON.parse(JSON.stringify(checkpoint))
  const honest = projection.stateSchema.parse(structuredClone(stored))
  assert.deepEqual(honest.surfaceNodes, [replacement.seq])
  assert.equal(honest.visibleRuntimeFacts.catalog, undefined)
  stored.surfaceNodes = [original.seq]
  stored.visibleRuntimeMessages = [stored.runtimeMessagesBySeq[`k${original.seq}`]]
  stored.visibleRuntimeFacts = { catalog: stored.visibleRuntimeMessages[0] }
  assert.throws(() => projection.stateSchema.parse(stored), /checkpoint presentation/u)
})

test('a reconstructed older settlement cannot replace the selected oversized publication', () => {
  const projection = createSessionLogProjection()
  const start = { seq: 0, type: 'turn/start', data: {} }
  const older = call('return 1', 'older-pending')
  const omitted = result(older.data.callId)
  const newer = call(`return '${'x'.repeat(600 * 1024)}'`, 'newer-oversized')
  const settled = result(newer.data.callId)
  const apply = (state, event) => projection.apply(state, event)
  const parse = state => projection.stateSchema.parse(JSON.parse(JSON.stringify(state)))
  const input = [start, older, newer, settled]
  for (let nativeCount = 0; nativeCount <= 8; nativeCount += 8) {
    const prefix = [...input]
    for (let index = 0; index < nativeCount; index += 1) {
      const callId = `read-before-reconstruction-${index}`
      prefix.push({ seq: next(), type: 'tool/call', data: { name: 'read', callId, arguments: '{}' } },
        { seq: next(), type: 'tool/result', data: { message: { source: { callId } } } })
    }
    const checkpoint = parse(prefix.reduce(apply, projection.init()))
    assert.equal(checkpoint.timeline.compacted, nativeCount > 0)
    const prune = { seq: next(), type: 'compaction/prune', data: { shadowedSeqs: [omitted.seq] } }
    const reconstructed = { ...omitted, seq: next(), sourceEventSeqs: [omitted.seq],
      surfaceOp: { op: 'replace', startSeq: omitted.seq, endSeq: omitted.seq } }
    const edit = { seq: next(), type: 'tool/call',
      data: { name: 'edit_run_code', callId: 'dispatch-edit', arguments: '{"edits":[]}' } }
    const suffix = [prune, reconstructed, edit]
    const restored = parse(suffix.reduce(apply, checkpoint))
    const full = withFullRetention(() => [...prefix, ...suffix].reduce(apply, projection.init()))
    assert.equal(restored.timeline.runSelectionIndex, full.timeline.latestRun.index)
    assert.equal(restored.timeline.runSelectionIndex, settled.seq)
    assert.equal(restored.timeline.latestRun, undefined)
    assert.equal(restored.timeline.editableRun, undefined)
    assert.equal(restored.timeline.hotCellDropped, true)
    assert.equal(restored.timeline.editTargets[`k${edit.seq}`][1], null)
    assert.equal(full.timeline.editTargets[`k${edit.seq}`][1].callSeq, newer.seq)
    assert.throws(() => parse({ ...restored, timeline: { ...restored.timeline, runSelectionIndex: older.seq } }), /checkpoint/u)
  }
})

test('a compacted checkpoint restores retained native settlements from their inline calls', () => {
  const projection = createSessionLogProjection()
  const events = [{ seq: 0, type: 'turn/start', data: {} }]
  for (let index = 0; index < 12; index += 1) {
    const callId = `native-${index}`
    events.push({ seq: next(), type: 'tool/call', data: { name: 'read', callId, arguments: '{}' } },
      { seq: next(), type: 'tool/result', data: { message: { source: { callId } } } })
  }
  const checkpoint = events.reduce((state, event) => projection.apply(state, event), projection.init())
  const restored = projection.stateSchema.parse(JSON.parse(JSON.stringify(checkpoint)))
  assert.ok(restored.timeline.retentionSummary.entries.length > 0)
  assert.deepEqual(restored.timeline.executableCalls, {})
  assert.equal(settlementList(restored.timeline).length, 8)
  assert.equal(restored.timeline.lastSuccessfulRunIndex, undefined)

  const code = 'return 42'
  const suffix = [call(code, 'fits'), result('fits'),
    { seq: next(), type: 'tool/call', data: { name: 'read', callId: 'native-suffix', arguments: '{}' } },
    { seq: next(), type: 'tool/result', data: { message: { source: { callId: 'native-suffix' } } } }]
  const continued = suffix.reduce((state, event) => projection.apply(state, event), restored)
  const parsed = projection.stateSchema.parse(JSON.parse(JSON.stringify(continued)))
  assert.equal(parsed.timeline.editableRun.source, code)
  assert.equal(parsed.timeline.hotCellDropped, false)
})

test('compacted checkpoints retain every reset fact independently of the replay budget', () => {
  const projection = createSessionLogProjection({ replayBudgetBytes: 1 })
  const events = [{ seq: 0, type: 'turn/start', data: {} }]
  const reset = () => ({ seq: next(), type: 'user/message', data: environmentResetMessage(), surfaceOp: 'append' })
  for (let index = 0; index < 12; index++) {
    const id = `reset-retention-${index}`
    events.push(call(`let value${index} = ${index}`, id), result(id))
    if (index === 0) events.push(reset())
  }
  events.push(reset())
  let state = projection.init()
  for (const event of events) state = projection.apply(state, event)
  assert.equal(state.timeline.compacted, true)
  const copy = () => JSON.parse(JSON.stringify(state))
  assert.doesNotThrow(() => projection.stateSchema.parse(copy()))
  const resets = state.timeline.eventFacts.filter(fact => fact.event.type === 'user/message')
  assert.equal(resets.length, 2, 'reset evidence survives both sides of the retained cell window')
  for (const removed of [[resets[0]], [resets[1]], resets]) {
    const damaged = copy()
    const indices = new Set(removed.map(fact => fact.eventIndex))
    damaged.timeline.eventFacts = damaged.timeline.eventFacts.filter(fact => !indices.has(fact.eventIndex))
    const remaining = damaged.timeline.eventFacts.findLast(fact => fact.event.type === 'user/message')
    if (remaining === undefined) delete damaged.timeline.environmentReset
    else damaged.timeline.environmentReset = { seq: remaining.event.seq, index: remaining.eventIndex }
    assert.throws(() => projection.stateSchema.parse(damaged), /checkpoint/)
  }
})

test('the retention window digests old payloads and keeps every cluster', () => withClusterCap(5000, () => {
  const events = []
  const payload = 'x'.repeat(2048)
  for (let index = 0; index < 12; index += 1) {
    const id = `call-${index}`
    events.push(call(`return '${payload}'`, id), result(id))
  }
  const state = fold(events)

  const all = settlementList(state)
  assert.equal(all.length, 12, 'the payload window folds no cluster')
  assert.equal(state.retentionSummary ?? null, null, 'nothing is folded below the cluster cap')
  assert.equal(executableList(state).length, 12, 'every call entry survives')
  assert.equal(resultList(state).length, 12, 'every normalized result survives')

  const retained = all.filter(settlement => typeof settlement.call.data.arguments === 'string')
  const digested = all.filter(settlement => typeof settlement.call.data.argumentsDigest === 'string')
  assert.equal(retained.length, 8, `the newest window keeps its text: ${retained.length}`)
  assert.equal(digested.length, 4, `the older cells carry digests: ${digested.length}`)
  for (const settlement of digested) {
    assert.match(settlement.call.data.argumentsDigest, /^[a-f0-9]{64}$/u)
    assert.ok(settlement.call.data.argumentsBytes > 2048, 'the digest records the byte length')
    // The cluster keeps what recovery and the run derivations read; only the
    // argument wire is replaced by a digest. A cluster that dropped these would
    // force a log refold for cells the window covers.
    assert.ok(settlement.normalized !== undefined, 'a digested cluster keeps its normalized result')
    assert.ok(settlement.publication !== undefined, 'a digested cluster keeps its publication')
  }
  // Every stored result keeps the shape recovery reads: the journal, or the error
  // that replaced it when the journal could not be normalized.
  for (const stored of resultList(state)) {
    assert.ok(stored.journal !== undefined || typeof stored.error === 'string',
      'a result keeps its journal or the recorded error')
  }
  assert.ok(state.retainedBytes < 4096 * 10, `digested clusters stay small: ${state.retainedBytes}`)
  validateSessionTimelineState(state)
}))

test('the newest run always stays inside the window so tips and edits keep working', () => {
  const events = []
  for (let index = 0; index < 2; index += 1) {
    const id = `keep-${index}`
    events.push(call(`return ${index}`, id), result(id))
  }
  const state = fold(events)
  assert.ok(state.latestRun?.source !== undefined, 'latestRun keeps its source')
  assert.equal(state.editableRun?.source, state.latestRun?.source)
})

test('a digested cluster can be refolded from the same events', () => withClusterCap(5000, () => {
  const events = []
  for (let index = 0; index < 10; index += 1) {
    const id = `refold-${index}`
    events.push(call(`return 'refold-${index}'`, id), result(id))
  }
  const state = fold(events)
  const oldest = settlementList(state)[0]
  assert.equal(oldest.call.data.arguments, undefined, 'the oldest cell keeps no text')
  let full
  withFullRetention(() => { full = fold(lastHistory) })
  assert.equal(Object.keys(full.settledResultsByEventSeq).length, 10, 'the full fold keeps every cluster')
  assert.equal(typeof settlementList(full)[0].call.data.arguments, 'string', 'and its text')
  assert.equal(full.retentionSummary, null, 'a full-retention fold never compacts')
}))

test('the newest cell keeps its payload when it fits the budget', () => {
  const events = []
  for (let index = 0; index < 4; index += 1) {
    const id = `hot-${index}`
    events.push(call(`return ${index}`, id), result(id))
  }
  const state = fold(events)
  assert.equal(typeof settlementList(state).at(-1).call.data.arguments, 'string')
  assert.ok(!state.hotCellDropped, 'a fitting hot cell is not reported as dropped')
})

test('a compacted state keeps its boundary and admits a refolded digest', () => {
  const events = []
  for (let index = 0; index < 8; index += 1) {
    const id = `summary-${index}`
    events.push(call(`return 'summary-${index}'`, id), result(id))
  }
  const state = fold(events)
  assert.equal(state.compacted ?? false, false, 'digesting a payload folds nothing')
  assert.equal(state.retentionSummary ?? null, null, 'the payload window folds nothing')
  validateSessionTimelineState(state)
  // A summary claiming a range that the fold never dropped is rejected by admission.
  assert.throws(() => validateRetentionSummary(state,
    { fromSeq: 1, toSeq: 2, count: 1, chainDigest: 'a'.repeat(64), entries: [] }),
  /retention|summary|invalid/iu)
})

// The floor is 8 cells: a window any smaller cannot keep the stored publication and
// the replay equal. At exactly that floor the property users buy must still hold —
// a digested cluster keeps what recovery reads, and an edit can refold its source.
test('at the supported floor a digested cluster still recovers bindings and refolds its source', () => withClusterCap(5000, () => {
  const events = []
  for (let index = 0; index < 12; index += 1) {
    const id = `floor-${index}`
    events.push(call(`return 'floor-${index}'`, id), result(id))
  }
  const state = fold(events)
  const settlements = settlementList(state)
  assert.equal(settlements.length, 12, 'no cluster is folded at the floor')
  const digested = settlements.filter(settlement => typeof settlement.call.data.argumentsDigest === 'string')
  assert.equal(digested.length, 4, 'cells beyond the floor window carry digests')
  for (const settlement of digested) {
    // Recovery reads the normalized result and the recorded observation, not the
    // argument text: both must survive for a cluster the window digested.
    assert.ok(settlement.normalized !== undefined, 'the normalized result survives digestion')
    assert.ok(settlement.publication !== undefined, 'the publication survives digestion')
    assert.equal(typeof settlement.identity, 'string', 'the observation identity survives digestion')
  }
  assert.equal(new Set(digested.map(settlement => settlement.identity)).size, 4,
    'each digested cluster keeps its own observation identity')
  // The edit path refolds the same slice at full retention and gets the source back.
  let full
  withFullRetention(() => { full = fold(lastHistory) })
  const recovered = Object.values(full.settledResultsByEventSeq)
    .map(pair => pair[1])
    .filter(settlement => typeof settlement.call.data.argumentsDigest !== 'string')
  assert.equal(recovered.length, 12, 'the refold restores the text for every cluster')
}))

test('a checkpoint stays below a small multiple of the payload budget', () => {
  // The budget bounds the retained payload, not the serialized checkpoint: the
  // selected run keeps its own copies (ADR 0032). Pin the multiplier rather than a
  // byte count, so the OOM bound stays checkable while the exact number moves.
  const budget = Number(process.env.DSH_PTC_RETENTION_BYTES)
  const payload = 'y'.repeat(300 * 1024)
  const events = []
  for (let index = 0; index < 12; index += 1) {
    const id = `big-${index}`
    events.push(call(`return '${payload}'`, id), result(id))
  }
  const state = fold(events)
  const total = Buffer.byteLength(JSON.stringify(state), 'utf8')
  const clusters = Object.keys(state.settledResultsByEventSeq).length
  const allowance = clusters * 2048
  assert.ok(total < budget * 3 + allowance,
    `checkpoint ${total} B must stay under 3x the ${budget} B budget plus ${allowance} B of cluster metadata`)
  assert.equal(state.hotCellDropped, false,
    'the newest cell fits the budget, so its payload is retained and no notice is due')
})

test('a digested dispatch and its digested target stop naming a source the window removed', () => {
  // Two payloads the window cannot hold: the cell an accepted edit captured, and a
  // cell after it. The dispatch fact keeps the call identity it was recorded with,
  // so the fold has to rewrite it: leaving the old target would keep a payload the
  // window dropped, and the round-trip check compares the fact with its own
  // re-derivation. A dispatch whose own arguments were digested keeps the digest
  // pair for the same reason.
  const padding = 'z'.repeat(600 * 1024)
  const events = [
    call(`/* ${padding} */\nlet captured = 1`, 'digest-target'),
    result('digest-target'),
    { seq: next(), type: 'tool/ptc-dispatch-start', data: {
      rootCallId: 'digest-target', parentCallId: 'digest-target', subCallId: 'digest-target:ptc:1',
      name: 'edit_run_code', argumentsDigest: 'f'.repeat(64), argumentsBytes: 2048,
    } },
    call(`/* ${padding} */\nconst after = 2`, 'digest-after'),
    result('digest-after'),
  ]
  const state = fold(events)
  const dispatchFact = state.eventFacts.find(fact => fact.event.type === 'tool/ptc-dispatch-start'
    && fact.event.data?.subCallId === 'digest-target:ptc:1')
  assert.ok(dispatchFact !== undefined, 'the dispatch keeps a fact')
  assert.equal(dispatchFact.selectedTarget, 'requires-log')
  assert.equal(dispatchFact.event.data.arguments, undefined)
  assert.equal(dispatchFact.event.data.argumentsDigest, 'f'.repeat(64),
    'a digested dispatch keeps the digest pair instead of the text')
  assert.match(dispatchFact.digest, /^[a-f0-9]{64}$/u)
  // The window digested both payloads; the dispatch was not folded away with them.
  const digested = settlementList(state)
    .filter(settlement => typeof settlement.call?.data?.argumentsDigest === 'string')
  assert.equal(digested.length, 2, JSON.stringify(digested.map(settlement => settlement.call?.seq)))
})

test('a dispatch fact drops the capture target the window digested', () => {
  // An edit target is captured while the call still carries its text, so the fact
  // records the source the edit would rewrite. Once the payload budget digests that
  // call, the fold can no longer derive it: admission re-derives every fact from the
  // retained tables, so a fact that still named the source would both keep a second
  // copy of the payload and fail its own round trip.
  const padding = 'z'.repeat(300 * 1024)
  const captured = call(`/* ${padding} */\nlet captured = 1`, 'captured')
  const capturedResult = result('captured')
  const dispatch = { seq: next(), type: 'tool/ptc-dispatch-start', data: {
    rootCallId: 'captured', parentCallId: 'captured', subCallId: 'captured:ptc:1',
    name: 'edit_run_code', argumentsDigest: 'f'.repeat(64), argumentsBytes: 2048,
  } }
  const events = [
    captured,
    capturedResult,
    dispatch,
    call(`/* ${padding} */\nconst after = 2`, 'after'),
    result('after'),
  ]
  // While the payload is retained, the fact names exactly the cell an edit captures.
  const live = fold(events.slice(0, 3))
  const liveTarget = live.eventFacts.find(fact => fact.event.type === 'tool/ptc-dispatch-start').selectedTarget
  assert.equal(liveTarget?.callSeq, captured.seq)
  assert.equal(liveTarget?.source, JSON.parse(captured.data.arguments).code)

  const state = fold(events)
  const stored = JSON.parse(JSON.stringify(state))
  const fact = stored.eventFacts.find(entry => entry.event.type === 'tool/ptc-dispatch-start')
  assert.equal(fact.selectedTarget, 'requires-log')
  assert.ok(JSON.stringify(fact).length < 4096,
    'the fact keeps its identity and digests instead of the source it dropped')
  assert.equal(stored.compacted, false, 'digesting a payload is not compaction')
  // This is the only shape that survives admission's own re-derivation of the fact.
  assert.equal(validateSessionTimelineState(stored), stored)
  // Keeping the old target — with the fact's digest recomputed for it — is a state
  // admission must refuse: the source it names is not in the checkpoint.
  const forged = JSON.parse(JSON.stringify(stored))
  const forgedFact = forged.eventFacts.find(entry => entry.event.type === 'tool/ptc-dispatch-start')
  forgedFact.selectedTarget = liveTarget
  const { digest: _digest, ...rest } = forgedFact
  forgedFact.digest = factDigest(rest)
  assert.throws(() => validateSessionTimelineState(forged), /nested edit target fact/u)
})

test('a digested cluster keeps each claimed call as an identity instead of its wire', () => {
  // The window replaces the argument wire of every call a digested journal names.
  // Identity survives: the same `global`/`member`/`ok`/`settle` with a digest of the
  // text and its byte length, so recovery can still match the call it recorded.
  const digested = digestJournalArguments(journal({ calls: [
    { global: 'tools', member: 'probe', args: '{"question":42}', ok: true, value: 'answer', settle: 0 },
    { global: 'code', member: 'log', ok: true, value: null, settle: 1 },
  ] }))
  assert.equal(digested.calls.length, 2)
  assert.deepEqual(digested.calls[0], {
    global: 'tools', member: 'probe', ok: true, value: 'answer', settle: 0,
    argsDigest: digestOf('{"question":42}'), argsBytes: 15,
  })
  assert.deepEqual(digested.calls[1], {
    global: 'code', member: 'log', ok: true, value: null, settle: 1,
  }, 'a call that carries no wire keeps the record it has')
  // A journal without calls and a value that is not a journal stay untouched.
  assert.deepEqual(digestJournalArguments(journal()).calls, [])
  assert.equal(digestJournalArguments(undefined), undefined)
  assert.deepEqual(digestJournalArguments({ status: 'noop' }), { status: 'noop' })
})

test('a compaction summary is refused when any part of it cannot be proved', () => {
  // Admission checks the summary shape, range, distinct folded and retained
  // identities, and a record for each folded result.
  const events = []
  const payload = 'x'.repeat(2048)
  for (let index = 0; index < 12; index += 1) {
    const id = `refuse-${index}`
    events.push(call(`return '${payload}'`, id), result(id))
  }
  const state = fold(events)
  const summary = state.retentionSummary
  assert.equal(validateRetentionSummary(state, summary), summary)
  const retainedSeqs = Object.values(state.settledResultsByEventSeq)
    .map(pair => Number(pair[0])).sort((left, right) => left - right)
  const refusals = [
    // The summary is a closed record: a field this generation never wrote cannot be
    // ignored, because it may describe a claim the reader does not know about.
    [{ ...summary, extra: true }, /invalid PTC session-log projection retention summary/u],
    [{ ...summary, count: 0 }, /invalid PTC session-log projection retention summary/u],
    [{ ...summary, fromSeq: summary.toSeq + 1 }, /invalid PTC session-log projection retention summary/u],
    [null, /invalid PTC session-log projection retention summary/u],
    // A result identity cannot be both folded and retained.
    [extendSummary(summary, [{ ...summary.entries[0], resultSeq: retainedSeqs[0] }]), /also retains settlement/u],
    // Each folded result needs one ordered record, and the range has to agree with
    // the records instead of being stated twice.
    [{ ...summary, entries: 'records' }, /inconsistent PTC session-log projection retention summary/u],
    [{ ...summary, entries: summary.entries.slice(0, -1) }, /inconsistent PTC session-log projection retention summary/u],
    [{ ...summary, entries: summary.entries.map(entry => ({ ...entry, argumentsDigest: 'not-a-digest' })) },
      /inconsistent PTC session-log projection retention summary/u],
    [{ ...summary, entries: [...summary.entries].reverse() }, /inconsistent PTC session-log projection retention summary/u],
    [{ ...summary, entries: summary.entries.map((entry, index) => index === 0 ? { ...entry, resultSeq: -0 } : entry) },
      /inconsistent PTC session-log projection retention summary/u],
    [{ ...summary, chainDigest: 'a'.repeat(63) }, /invalid PTC session-log projection retention summary/u],
  ]
  for (const [candidate, expected] of refusals) assert.throws(
    () => validateRetentionSummary(state, candidate), expected)
  // A retained entry that lost its settlement or its call cannot be proved either:
  // the window claims a cluster the checkpoint does not describe.
  assert.throws(() => validateRetentionSummary(
    { ...state, settledResultsByEventSeq: { ...state.settledResultsByEventSeq, broken: [undefined, undefined] } }, summary),
  /invalid PTC session-log projection retention window/u)
  assert.throws(() => validateRetentionSummary({ ...state, executableCalls: {} }, summary),
    /lost the call of a retained settlement/u)
})

test('a caller holding the log proves the recorded summary chain instead of trusting it', () => {
  // Admission receives no session log, so it can only check that a compacted
  // checkpoint's summary is internally consistent. A caller that does hold the log
  // recomputes the chain of the dropped range: a summary that certifies itself is
  // exactly what an earlier version let through.
  const events = []
  const payload = 'x'.repeat(2048)
  for (let index = 0; index < 12; index += 1) {
    const id = `verify-${index}`
    events.push(call(`return '${payload}'`, id), result(id))
  }
  const state = fold(events)
  const summary = state.retentionSummary
  assert.equal(summary.count, 4, 'the fixture folds four clusters into the summary')
  assert.deepEqual(verifyRetentionSummaryAgainstEvents(summary, lastHistory), summary)
  // Without the log there is nothing to verify, which is a refusal rather than an
  // acceptance: a caller that cannot read the events must not report a proved chain.
  assert.throws(() => verifyRetentionSummaryAgainstEvents(summary, undefined),
    /unverifiable PTC session-log projection retention summary/u)
  // A summary whose range no longer matches the log cannot be proved either.
  assert.throws(() => verifyRetentionSummaryAgainstEvents({ ...summary, chainDigest: 'b'.repeat(64) }, lastHistory),
    /inconsistent PTC session-log projection retention summary/u)
  assert.throws(() => verifyRetentionSummaryAgainstEvents({ ...summary, count: summary.count + 1 }, lastHistory),
    /inconsistent PTC session-log projection retention summary/u)
  const entries = summary.entries.map((entry, index) => index === 0
    ? { ...entry, successfulRunIndex: entry.successfulRunIndex - 1 } : entry)
  assert.throws(() => verifyRetentionSummaryAgainstEvents({ ...summary, entries, chainDigest: chainOfEntries(entries) }, lastHistory),
    /inconsistent PTC session-log projection retention summary/u)
  // The same check refuses a range the log never dropped, so an empty claim is not
  // proved by vacuous agreement.
  assert.throws(() => verifyRetentionSummaryAgainstEvents({ ...summary, fromSeq: 0, toSeq: 0 }, lastHistory),
    /inconsistent PTC session-log projection retention summary/u)
})

test('an edit refolds the settlement its summary describes and refuses a disagreement', () => {
  // The checkpoint's summary and the log meet here: the log is folded again with
  // pruning disabled, the settlement behind the editable run is turned into a summary
  // record, and the recorded record must equal it.
  const events = []
  const payload = 'x'.repeat(2048)
  for (let index = 0; index < 12; index += 1) {
    const id = `refold-edit-${index}`
    events.push(call(`return '${payload}'`, id), result(id))
  }
  const state = fold(events)
  const summary = state.retentionSummary
  // The newest cluster is pinned, so a full refold of the whole log finds the run
  // outside the summary range and has nothing to compare.
  const newest = refoldEditableSettlement(lastHistory, summary)
  assert.equal(newest.run?.callSeq, state.editableRun.callSeq)
  assert.equal(newest.mismatch, false)
  // A log that ends inside the dropped range puts the editable run in the summary,
  // which is the only place both sides describe the same cluster. The recorded
  // record matches, so the edit may proceed on it.
  const cutoff = summary.toSeq
  const truncated = lastHistory.filter(event => event.seq <= cutoff)
  const matching = refoldEditableSettlement(truncated, summary)
  assert.ok(matching.run !== undefined, 'the refold reads the cell from the log')
  assert.equal(matching.mismatch, false, 'the summary describes the cluster the log holds')
  // The same cluster with a record that names different bytes is not the one the log
  // holds: neither side may be used, so the caller is told they disagree.
  const damaged = { ...summary, entries: summary.entries.map((entry, index) => index === summary.entries.length - 1
    ? { ...entry, argumentsDigest: 'c'.repeat(64) } : entry) }
  const mismatched = refoldEditableSettlement(truncated, damaged)
  assert.equal(mismatched.run, undefined)
  assert.equal(mismatched.mismatch, true)
  // A summary that does not name the cluster at all yields the run alone: there is
  // nothing to disagree with.
  const unnamed = refoldEditableSettlement(truncated, { ...summary, entries: summary.entries.slice(0, -1) })
  assert.equal(unnamed.run?.callSeq, matching.run.callSeq)
  assert.equal(unnamed.mismatch, false)
  // A caller without events gets no run and no disagreement claim.
  assert.deepEqual(refoldEditableSettlement(undefined, summary), { run: undefined, mismatch: false })
})
