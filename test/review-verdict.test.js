import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { beginReview, checkCandidate, preCommit, recordReview, reviewRequired, verifyCandidate } from '../scripts/review-findings.mjs'

const entry = (name, value = 'base', mode = '100644') => ({
  path: Buffer.from(name), identity: mode + ' blob ' + value,
})

test('review exemptions apply only to regular guide edits and standalone test additions', () => {
  const guide = entry('README.md')
  const updated = entry('README.md', 'next')
  const regression = entry('test/example.test.js')
  assert.equal(reviewRequired([guide], [updated, regression]), false)
  for (const path of ['internal/projection-retention.js', 'internal/session-journal-recovery.js',
    'test/example.test.js', 'AGENTS.md', 'docs/adr/example.md', 'docs/verification.md',
    '.githooks/pre-commit', 'scripts/review-findings.mjs', 'semantic-obligations.json']) {
    assert.equal(reviewRequired([guide, entry(path)], [updated, entry(path, 'next')]), true, path)
  }
  assert.equal(reviewRequired([guide], []), true)
  assert.equal(reviewRequired([regression], [entry('test/renamed.test.js')]), true)
  for (const mode of ['100755', '120000']) {
    assert.equal(reviewRequired([], [entry('README.md', 'new', mode)]), true)
  }
})

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'review-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root })
  git('init', '-q')
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base')
  commit()
  const change = async value => {
    await writeFile(join(root, 'index.js'), value)
    git('add', 'index.js')
  }
  await change('export default 1')
  return { root, change, commit }
}

const check = root => checkCandidate(root, { verify: async () => ({ kind: 'full' }) })
const clean = ({ id }) => 'REVIEW ' + id + '\nChecked the changed export\nVERDICT: NO FINDINGS'

test('a verification proof cannot authorize a runtime change without matching independent evidence', async t => {
  const { root, change, commit } = await fixture(t)
  await check(root)
  await assert.rejects(preCommit(root), /independent review required/)
  const first = await beginReview(root)
  await recordReview(root, clean(first))
  await preCommit(root)
  await beginReview(root)
  await assert.rejects(preCommit(root), /independent review required/)
  await assert.rejects(recordReview(root, clean(first)), /no matching/)
  await assert.rejects(preCommit(root), /independent review required/)
  await recordReview(root, clean(await beginReview(root)))
  await assert.rejects(recordReview(root, clean(first)), /no matching/)
  await preCommit(root)
  await change('export default 2')
  await assert.rejects(preCommit(root), /source tree changed/)
  await check(root)
  await assert.rejects(preCommit(root), /independent review required/)
  await recordReview(root, clean(await beginReview(root)))
  commit()
  await assert.rejects(preCommit(root), /HEAD moved/)
})

test('negative, incomplete and stale reviews cannot authorize a changed candidate', async t => {
  const { root, change } = await fixture(t)
  await check(root)
  for (const outcome of ['FINDINGS', 'INCOMPLETE', 'FINDINGS\nVERDICT: NO FINDINGS']) {
    const review = await beginReview(root)
    await assert.rejects(recordReview(root, clean(review).replace('NO FINDINGS', outcome)), /no matching/)
    await assert.rejects(preCommit(root), /independent review required/)
  }
  const review = await beginReview(root)
  await change('export default 3')
  await assert.rejects(recordReview(root, clean(review)), /no matching/)
  await assert.rejects(checkCandidate(root, { verify: () => change('export default 4') }), /source tree changed/)
  await assert.rejects(preCommit(root), /no review verification proof/)
})

test('temporarily hiding runtime edits cannot select documentation verification', async t => {
  const { root } = await fixture(t)
  await writeFile(join(root, 'README.md'), '# Guide')
  await assert.rejects(checkCandidate(root, {
    verify: async (directory, options) => {
      await rm(join(directory, 'index.js'))
      try {
        return await verifyCandidate(directory, options)
      } finally {
        await writeFile(join(directory, 'index.js'), 'export default 1')
      }
    },
  }), /candidate changed before verification classification/)
  await assert.rejects(preCommit(root), /no review verification proof/)
})
