import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hostSessionFixture, hostSessionPersistencePlugin } from './dsh-host-contract.mjs'

async function main() {
  const consumer = process.cwd()
  const require = createRequire(join(consumer, 'package.json'))
  const load = name => import(pathToFileURL(require.resolve(name)).href)
  const pluginRoot = dirname(require.resolve('dsh-ptc-plus/package.json'))
  const pluginModule = name => import(pathToFileURL(join(pluginRoot, 'internal', name)).href)
  const [{ Context }, { detached, SessionStore, dataServices }, jsonl, { createUserMessage }, direct, config, events] = await Promise.all([
    load('@deepseek-ai/cordis'),
    hostSessionFixture(load),
    load('@deepseek-ai/dsh-session-persistence-jsonl'),
    load('@deepseek-ai/dsh-llm'),
    pluginModule('direct-surface-owner.js'),
    pluginModule('config-spec.js'),
    pluginModule('session-events.js'),
  ])
  const root = await mkdtemp(join(tmpdir(), 'ptc-host-message-persistence-'))
  const ctx = new Context()
  const fibers = []
  let owner
  try {
    for (const service of [...dataServices, SessionStore]) {
      fibers.push(ctx.plugin(service))
      await fibers.at(-1).await()
    }
    fibers.push(ctx.plugin(hostSessionPersistencePlugin(jsonl), { root, compression: 'zstd' }))
    await fibers.at(-1).await()
    const persistence = ctx.get('sessionPersistence')
    const session = detached('argument-diagnostic-roundtrip', ctx)
    owner = direct.createDirectSurfaceOwner({ runtimeConfig: config.CONFIG_DEFAULTS, sessionId: agent => agent.id })
    for (const nested of [false, true]) {
      const result = owner.argumentDiagnostic({
        name: 'run_code',
        agent: { id: session.id },
        arguments: { code: 'return 1', ...(nested ? { description: 'Run' } : {}) },
      }, { isError: true, error: { message: 'missing required property "description"' } })
      session.append('agent/inbox/spliced', {
        target: 'next-step', start: nested ? 1 : 0, inserted: result.additionalContexts,
      })
    }
    session.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue after diagnostic' }],
    }), { surfaceOp: 'append' })
    const messages = session.deriveMessages()
    const recordType = 'plugin:dsh-ptc-plus/host-contract'
    const recordSeq = events.appendSessionPluginRecord(session, recordType, { accepted: true })
    assert.deepEqual(session.deriveMessages(), messages, 'a plugin record must stay off the model surface')
    const expected = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : events.sessionEvents(session)
    const write = await persistence.create(session.header)
    try {
      await write.append(expected)
      await write.flush()
    } finally {
      await write.close()
    }
    const read = await persistence.open(session.id, 'read')
    let stored
    try {
      stored = await read.read()
    } finally {
      await read.close()
    }
    assert.deepEqual(stored.events, expected)
    assert.equal(stored.events[recordSeq]?.type, recordType)
    assert.deepEqual(stored.events[recordSeq]?.data, { accepted: true })
    assert.ok((await readdir(root, { recursive: true })).some(file => file.endsWith('.jsonl.zstd')))
    console.log('compressed Session persistence preserved diagnostic message identities and a model-hidden plugin record')
  } finally {
    owner?.dispose()
    for (const fiber of fibers.reverse()) await fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
