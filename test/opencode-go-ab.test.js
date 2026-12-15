import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pilotOptions, pilotRoute } from '../scripts/opencode-go-ab.mjs'

test('pilot requires an explicit model and an exact live opt-in', () => {
  assert.deepEqual(pilotOptions(['ox-alpha-free']), { model: 'ox-alpha-free', live: false })
  assert.equal(pilotOptions(['deepseek-v4.1', '--run']).live, true)
  for (const args of [[], ['--run'], ['model', '--live'], ['model', '--run', '--run']]) {
    assert.throws(() => pilotOptions(args))
  }
})

test('pilot isolates the declared model and replaces the session routing header', () => {
  const source = { apiKeyEnv: 'OPENCODE_GO_API_KEY', api: 'openai-completions',
    baseURL: 'https://opencode.ai/zen/go/v1', models: [{ id: 'free' }, { id: 'other' }],
    headers: { 'x-opencode-session': 'previous', extra: 'unused' } }
  const rows = [{ id: 'llm-pi-ai', config: { providers: { 'opencode-go': source } } }]
  const route = pilotRoute(rows, 'free')
  assert.deepEqual(route.models, [{ id: 'free' }])
  assert.deepEqual(Object.keys(route.headers), ['x-opencode-session'])
  assert.notEqual(route.headers['x-opencode-session'], 'previous')
  assert.notDeepEqual(route.headers, pilotRoute(rows, 'free').headers)
  assert.throws(() => pilotRoute(rows, 'absent'))
  assert.equal(source.models.length, 2)
  source.baseURL = 'https://example.invalid'
  assert.throws(() => pilotRoute(rows, 'free'))
})
