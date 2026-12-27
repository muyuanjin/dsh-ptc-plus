import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { backendTestFiles } from './test-suite-files.mjs'

// The longest suites take a full runner on their own. Spread other long
// files across the remaining runners before dealing the sorted inventory.
const slow = [
  'explicit-resource-lowering', 'stateful-iteration-source-environments',
  'user-bindings-runtime', 'kernel-worker-settlement', 'plugin-durability-recovery-boundaries',
  'stateful-loop-candidate-scope', 'stateful-declaration-targets', 'user-bindings-history',
  'user-bindings-recovery', 'stateful-compiler-intrinsics', 'plugin-lifecycle',
  'stateful-export-decorators', 'plugin-repl-language', 'plugin-durability-recovery',
  'plugin-program-bindings', 'repl-value-observer', 'plugin-repl-scope-updates', 'compiler-platform',
].map(name => 'test/' + name + '.test.js')

export const shardCount = 18

export function partition(files) {
  const remaining = new Set(files)
  const groups = Array.from({ length: shardCount }, () => [])
  let index = 0
  for (const file of slow) {
    if (remaining.delete(file)) groups[index++].push(file)
  }
  const reserved = Math.min(2, index)
  index = 0
  for (const file of remaining) groups[reserved + index++ % (groups.length - reserved)].push(file)
  assert.deepEqual(groups.flat().sort(), [...files].sort())
  return groups
}

export function validateShard(payload, identity, index, files) {
  assert.deepEqual(payload.identity, identity)
  assert.equal(payload.index, index)
  assert.deepEqual(payload.files, files)
  assert.ok(Array.isArray(payload.result) && payload.result.length > 0, 'empty V8 evidence')
}

export async function collectShard(index, identity, output, runCoverage) {
  const files = partition(await backendTestFiles(process.cwd(), { coverage: true }))[index]
  assert.ok(files?.length, 'invalid or empty coverage shard')
  const { createCoverageReport } = await import('./coverage-report.mjs')
  return runCoverage({
    selectedTestFiles: files,
    async collect(directory) {
      // Merge V8 ranges before transferring them. Remapping each shard to
      // Istanbul first would change which branches are counted.
      const { report } = createCoverageReport({ root: process.cwd(), directory, reporters: [] })
      const { result } = await report._getMergedProcessCovAsync()
      const payload = { identity, index, files, result, 'source-map-cache': report.sourceMapCache }
      validateShard(payload, identity, index, files)
      await mkdir(output, { recursive: true })
      await writeFile(join(output, index + '.json'), JSON.stringify(payload), { flag: 'wx' })
      return 0
    },
  })
}

export async function verifyShards(directory, identity) {
  const groups = partition(await backendTestFiles(process.cwd(), { coverage: true }))
  assert.deepEqual((await readdir(directory)).sort(), groups.map((_, i) => i + '.json').sort())
  for (const [index, files] of groups.entries()) {
    const payload = JSON.parse(await readFile(join(directory, index + '.json'), 'utf8'))
    validateShard(payload, identity, index, files)
  }
}
