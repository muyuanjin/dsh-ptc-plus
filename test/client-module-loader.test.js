import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import config from '../scripts/client-test.config.mjs'

test('Client resolves embedded chunks once per bundle and imports their external dependencies', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ptc-client-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'client.js')
  await writeFile(path, `
    window.__ModuleLoader__.load({id: "sample", factory: require => {
      const exports = {}
      exports.first = require("./wrapper.js")
      exports.second = require("./value.js")
      return exports
    }})
    window.__ModuleLoader__.load({id: "sample", chunk: "wrapper.js",
      factory: require => require("./value.js")})
    window.__ModuleLoader__.load({id: "sample", chunk: \`value.js\`,
      factory: require => ({ value: require("node:path").basename("/a/b") })})
  `)
  const plugin = config.plugins.find(plugin => plugin.name === 'ptc-public-client-test-modules')
  const code = plugin.load('\0ptc-client-test:' + path)
  const loaded = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  assert.deepEqual(loaded.first, { value: 'b' })
  assert.equal(loaded.first, loaded.second)
})
