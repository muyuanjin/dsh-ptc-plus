import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  beginReview, recordReview, checkCandidate, preCommit, installHook,
  indexTreeFingerprint, sourceTreeFingerprint, verificationCommand,
} from '../scripts/review-findings.mjs'
import { writeRawFilenameFixture } from './raw-filename-fixture.js'

async function repository(t, prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => rm(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '--quiet'], { cwd: root })
  return root
}

async function committedRepository(t, prefix) {
  const root = await repository(t, prefix)
  await writeFile(path.join(root, 'base.txt'), 'base\n')
  execFileSync('git', ['add', 'base.txt'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })
  return root
}

function headOf(root) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
}

async function recordCleanVerdict(root) {
  const { id } = await beginReview(root)
  await recordReview(root, 'REVIEW ' + id + '\nChecked both paths\nVERDICT: NO FINDINGS')
}

function usesWindowsGitPathSemantics(root) {
  const execPath = execFileSync('git', ['--exec-path'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  return /^[A-Za-z]:[\\/]/.test(execPath) || execPath.startsWith('\\\\')
}

test('documentation proof exempts README edits and requires the exact prospective index', async t => {
  const root = await committedRepository(t, 'ptc-review-documentation-')
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { verify: 'node -e "process.exit(77)"' } }))
  execFileSync('git', ['add', 'package.json'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test', 'commit', '--quiet', '-m', 'manifest'], { cwd: root })
  await writeFile(path.join(root, 'README.md'), '# Guide\n')
  await checkCandidate(root)
  execFileSync('git', ['add', 'README.md'], { cwd: root })
  await preCommit(root)
  execFileSync('git', ['reset', '--quiet', 'HEAD', '--', 'README.md'], { cwd: root })
  await assert.rejects(() => preCommit(root), /staged tree differs/)
  await writeFile(path.join(root, 'runtime.js'), 'export const value = 42\n')
  await assert.rejects(() => preCommit(root), /source tree changed/)
})

test('verification rejects a HEAD change while the candidate contents remain identical', async t => {
  const root = await committedRepository(t, 'ptc-review-head-during-check-')
  await assert.rejects(() => checkCandidate(root, {
    verify: async () => {
      execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
        'commit', '--allow-empty', '--quiet', '-m', 'concurrent'], { cwd: root })
    },
  }), /HEAD changed during deterministic verification/)
})

function gitConfigValue(root, key) {
  try {
    return execFileSync('git', ['config', '--bool', '--get', key], {
      cwd: root,
      encoding: 'utf8',
    }).trim()
  } catch (error) {
    if (error.status === 1) return undefined
    throw error
  }
}

async function gitIndexBytes(root) {
  const index = execFileSync('git', ['rev-parse', '--git-path', 'index'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  return readFile(path.resolve(root, index))
}

test('rejects a commit whose index omits part of the verified source tree', async (t) => {
  const root = await repository(t, 'ptc-review-index-proof-')
  const first = path.join(root, 'fix-a.txt')
  const second = path.join(root, 'fix-b.txt')
  await writeFile(first, 'base-a\n')
  await writeFile(second, 'base-b\n')
  execFileSync('git', ['add', 'fix-a.txt', 'fix-b.txt'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })

  await writeFile(first, 'fixed-a\n')
  await writeFile(second, 'fixed-b\n')
  await checkCandidate(root, { verify: async () => {} })
  await recordCleanVerdict(root)

  execFileSync('git', ['add', 'fix-a.txt'], { cwd: root })
  await assert.rejects(
    () => preCommit(root),
    /staged tree differs from the source tree verified by npm run check/,
  )

  execFileSync('git', ['add', 'fix-b.txt'], { cwd: root })
  assert.equal((await preCommit(root)).state, 'verified')
  assert.equal(await indexTreeFingerprint(root), await sourceTreeFingerprint(root))

  await unlink(second)
  await checkCandidate(root, { verify: async () => {} })
  await recordCleanVerdict(root)
  execFileSync('git', ['add', 'fix-b.txt'], { cwd: root })
  assert.equal((await preCommit(root)).state, 'verified')
  assert.equal(await indexTreeFingerprint(root), await sourceTreeFingerprint(root))
})

test('rejects malformed verification proof instead of treating it as absent', async (t) => {
  const root = await committedRepository(t, 'ptc-review-malformed-proof-')
  const proof = path.join(root, '.git/review-findings/verified-tree')
  await mkdir(path.dirname(proof), { recursive: true })

  await writeFile(proof, 'not JSON\n')
  await assert.rejects(() => preCommit(root), /verification proof is malformed/)

  await writeFile(proof, '{"head":"only-head"}\n')
  await assert.rejects(() => preCommit(root), /verification proof is malformed/)
})

test('fingerprints checkout content independently of staging state', async (t) => {
  const root = await repository(t, 'ptc-review-fingerprint-')
  const tracked = path.join(root, 'tracked.txt')
  await writeFile(tracked, 'one\n')
  execFileSync('git', ['add', 'tracked.txt'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })

  const initialIndex = indexTreeFingerprint(root)
  const initialIndexBytes = await gitIndexBytes(root)
  await writeFile(tracked, 'two\n')
  const unstaged = await sourceTreeFingerprint(root)
  assert.equal(indexTreeFingerprint(root), initialIndex)
  assert.deepEqual(await gitIndexBytes(root), initialIndexBytes)
  execFileSync('git', ['add', 'tracked.txt'], { cwd: root })
  assert.equal(await sourceTreeFingerprint(root), unstaged)

  await writeFile(tracked, 'three\n')
  assert.notEqual(await sourceTreeFingerprint(root), unstaged)
  await unlink(tracked)
  assert.notEqual(await sourceTreeFingerprint(root), unstaged)

  const removedAddition = path.join(root, 'removed-addition.txt')
  await writeFile(removedAddition, 'staged then removed\n')
  execFileSync('git', ['add', 'removed-addition.txt'], { cwd: root })
  await unlink(removedAddition)
  const withoutRemovedAddition = await sourceTreeFingerprint(root)
  execFileSync('git', ['add', '--all'], { cwd: root })
  assert.equal(indexTreeFingerprint(root), withoutRemovedAddition)
})

test('fingerprints staged renames independently of Git rename detection', async (t) => {
  const root = await repository(t, 'ptc-review-rename-')
  const large = `${Array.from({ length: 40 }, (_unused, index) => `line ${index}`).join('\n')}\n`
  await writeFile(path.join(root, 'before.txt'), 'before\n')
  await writeFile(path.join(root, 'bulk.txt'), large)
  execFileSync('git', ['add', 'before.txt', 'bulk.txt'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })

  execFileSync('git', ['mv', 'before.txt', 'after.txt'], { cwd: root })
  assert.match(execFileSync('git', ['diff', '--cached', '--name-status'], { cwd: root, encoding: 'utf8' }), /^R100\tbefore\.txt\tafter\.txt$/m)
  const renamedTree = indexTreeFingerprint(root)
  const renamedIndex = await gitIndexBytes(root)
  assert.equal(await sourceTreeFingerprint(root), renamedTree)
  assert.equal(indexTreeFingerprint(root), renamedTree)
  assert.deepEqual(await gitIndexBytes(root), renamedIndex)

  execFileSync('git', ['mv', 'bulk.txt', 'bulk-renamed.txt'], { cwd: root })
  await writeFile(path.join(root, 'bulk-renamed.txt'), large.replace('line 20', 'line twenty'))
  execFileSync('git', ['add', 'bulk-renamed.txt'], { cwd: root })
  assert.match(execFileSync('git', ['diff', '--cached', '--name-status'], { cwd: root, encoding: 'utf8' }), /^R\d+\tbulk\.txt\tbulk-renamed\.txt$/m)
  assert.equal(await sourceTreeFingerprint(root), indexTreeFingerprint(root))

  await writeFile(path.join(root, 'bulk-renamed.txt'), `${large.replace('line 20', 'line twenty')}unstaged\n`)
  assert.notEqual(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
  execFileSync('git', ['add', 'bulk-renamed.txt'], { cwd: root })
  assert.equal(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
})

test('fingerprints renames into special and nested paths through the commit gate', async (t) => {
  const root = await repository(t, 'ptc-review-rename-gate-')
  await mkdir(path.join(root, 'plain'))
  await writeFile(path.join(root, 'plain', 'spaced name.txt'), 'spaced\n')
  await writeFile(path.join(root, 'plain', 'naïve-ß.txt'), 'unicode\n')
  execFileSync('git', ['add', '--all'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })

  await mkdir(path.join(root, 'moved', 'deeper'), { recursive: true })
  execFileSync('git', ['mv', 'plain/spaced name.txt', 'moved/deeper/spaced name.txt'], { cwd: root })
  execFileSync('git', ['mv', 'plain/naïve-ß.txt', 'moved/naïve-ß.txt'], { cwd: root })

  const renamedTree = indexTreeFingerprint(root)
  const indexBytes = await gitIndexBytes(root)
  await checkCandidate(root, { verify: async () => {} })
  await recordCleanVerdict(root)
  assert.equal(await sourceTreeFingerprint(root), renamedTree)
  assert.equal(indexTreeFingerprint(root), renamedTree)
  assert.equal((await preCommit(root)).state, 'verified')
  assert.deepEqual(await gitIndexBytes(root), indexBytes)
})

test('rejects scratch administration failures before touching the target index', async (t) => {
  const root = await repository(t, 'ptc-review-scratch-failure-')
  await writeFile(path.join(root, 'tracked.txt'), 'base\n')
  execFileSync('git', ['add', 'tracked.txt'], { cwd: root })
  const indexTree = indexTreeFingerprint(root)
  const indexBytes = await gitIndexBytes(root)
  await writeFile(path.join(root, '.git', 'review-findings'), 'blocks scratch metadata\n')

  await assert.rejects(() => sourceTreeFingerprint(root), /review-findings/)
  assert.equal(indexTreeFingerprint(root), indexTree)
  assert.deepEqual(await gitIndexBytes(root), indexBytes)
})

test('preserves unmaterialized entries in a sparse checkout fingerprint', async (t) => {
  const root = await repository(t, 'ptc-review-sparse-tree-')
  await mkdir(path.join(root, 'visible'))
  await mkdir(path.join(root, 'hidden'))
  await writeFile(path.join(root, 'visible', 'tracked.txt'), 'visible\n')
  await writeFile(path.join(root, 'hidden', 'tracked.txt'), 'hidden\n')
  execFileSync('git', ['add', 'visible/tracked.txt', 'hidden/tracked.txt'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })
  execFileSync('git', ['sparse-checkout', 'init', '--cone'], { cwd: root })
  execFileSync('git', ['sparse-checkout', 'set', 'visible'], { cwd: root })

  assert.match(execFileSync('git', ['ls-files', '-t', 'hidden/tracked.txt'], {
    cwd: root, encoding: 'utf8',
  }), /^S /)
  assert.equal(await sourceTreeFingerprint(root), indexTreeFingerprint(root))

  await writeFile(path.join(root, 'visible', 'tracked.txt'), 'changed\n')
  assert.notEqual(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
  execFileSync('git', ['add', 'visible/tracked.txt'], { cwd: root })
  assert.equal(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
})

test('treats pathspec-looking filenames as literal source paths', async (t) => {
  const root = await repository(t, 'ptc-review-literal-path-')
  if (usesWindowsGitPathSemantics(root)) {
    t.skip('The active Git cannot represent the colon in this filename')
    return
  }
  const tracked = path.join(root, ':(exclude)base')
  const untracked = path.join(root, ':(top)untracked')
  await writeFile(tracked, 'tracked\n')
  execFileSync('git', ['--literal-pathspecs', 'add', '--', ':(exclude)base'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })
  assert.equal(await sourceTreeFingerprint(root), indexTreeFingerprint(root))

  await writeFile(tracked, 'changed tracked\n')
  assert.notEqual(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
  execFileSync('git', ['--literal-pathspecs', 'add', '--', ':(exclude)base'], { cwd: root })
  assert.equal(await sourceTreeFingerprint(root), indexTreeFingerprint(root))

  await writeFile(untracked, 'untracked\n')
  assert.notEqual(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
  await writeFile(untracked, 'changed\n')
  assert.notEqual(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
  execFileSync('git', ['--literal-pathspecs', 'add', '--', ':(top)untracked'], { cwd: root })
  assert.equal(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
})

test('preserves raw POSIX filename bytes in source fingerprints', async (t) => {
  const root = await repository(t, 'ptc-review-raw-path-')
  if (usesWindowsGitPathSemantics(root)) {
    t.skip('The active Git cannot represent arbitrary POSIX filename bytes')
    return
  }
  const file = await writeRawFilenameFixture(
    root,
    Buffer.from([0x72, 0x61, 0x77, 0x2d, 0xff]),
    'base\n',
  )
  if (file === undefined) {
    t.skip('The active filesystem cannot represent arbitrary POSIX filename bytes')
    return
  }
  execFileSync('git', ['add', '--all'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })
  assert.equal(await sourceTreeFingerprint(root), indexTreeFingerprint(root))

  await writeFile(file, 'changed\n')
  assert.notEqual(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
  execFileSync('git', ['add', '--all'], { cwd: root })
  assert.equal(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
})

test('uses Git canonical content for source trees', async (t) => {
  const root = await repository(t, 'ptc-review-git-tree-')
  await writeFile(path.join(root, '.gitattributes'), '*.txt text eol=lf\n')
  const transformed = path.join(root, 'transformed.txt')
  await writeFile(transformed, 'one\ntwo\n')
  execFileSync('git', ['add', '.gitattributes', 'transformed.txt'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })

  await writeFile(transformed, 'one\r\ntwo\r\n')
  const canonicalSource = await sourceTreeFingerprint(root)
  execFileSync('git', ['add', 'transformed.txt'], { cwd: root })
  assert.equal(indexTreeFingerprint(root), canonicalSource)
  assert.match(canonicalSource, /^[0-9a-f]{40,64}$/)
})

test('fingerprinting honors repository attributes without retaining temporary objects or changing the index', async t => {
  const root = await committedRepository(t, 'ptc-review-object-isolation-')
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: root })
  await writeFile(path.join(root, '.git/info/attributes'), '*.txt text eol=lf\n')
  const indexTree = indexTreeFingerprint(root)
  const indexBytes = await gitIndexBytes(root)
  await writeFile(path.join(root, 'base.txt'), 'base\r\n')
  assert.equal(await sourceTreeFingerprint(root), indexTree)

  const content = 'an uncommitted object used only by the fingerprint\n'
  const objectId = execFileSync('git', ['hash-object', '--stdin'], {
    cwd: root, input: content, encoding: 'utf8',
  }).trim()
  await writeFile(path.join(root, 'draft.txt'), content)
  assert.notEqual(await sourceTreeFingerprint(root), indexTree)
  assert.throws(() => execFileSync('git', ['cat-file', '-e', objectId], { cwd: root, stdio: 'pipe' }))
  assert.deepEqual(await gitIndexBytes(root), indexBytes)
})

test('source fingerprints retain the repository object format', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ptc-review-sha256-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '--quiet', '--object-format=sha256'], { cwd: root })
  await writeFile(path.join(root, 'source.txt'), 'source\n')
  execFileSync('git', ['add', 'source.txt'], { cwd: root })
  const expected = indexTreeFingerprint(root)
  assert.equal(expected.length, 64)
  assert.equal(await sourceTreeFingerprint(root), expected)
})

test('uses Git symlink identity for source trees', async (t) => {
  const root = await repository(t, 'ptc-review-git-symlink-tree-')
  if (gitConfigValue(root, 'core.symlinks') === 'false') {
    t.skip('The active Git is configured not to preserve symlink entries')
    return
  }
  const target = path.join(root, 'target.txt')
  const link = path.join(root, 'target-link')
  const changedTarget = path.join(root, 'changed-target.txt')
  await writeFile(target, 'target\n')
  await writeFile(changedTarget, 'changed target\n')
  try {
    await symlink('target.txt', link, 'file')
  } catch (error) {
    if (['EACCES', 'EPERM', 'UNKNOWN'].includes(error?.code)) {
      t.skip('The filesystem does not permit symbolic links')
      return
    }
    throw error
  }
  execFileSync('git', ['add', 'target.txt', 'changed-target.txt', 'target-link'], { cwd: root })
  assert.equal(indexTreeFingerprint(root), await sourceTreeFingerprint(root))
  await unlink(link)
  await symlink('changed-target.txt', link, 'file')
  assert.notEqual(await sourceTreeFingerprint(root), indexTreeFingerprint(root))
  execFileSync('git', ['add', 'target-link'], { cwd: root })
  assert.equal(indexTreeFingerprint(root), await sourceTreeFingerprint(root))
})

test('rejects a mode-only index change made after verification', async (t) => {
  const root = await repository(t, 'ptc-review-mode-proof-')
  const hook = path.join(root, 'hook.sh')
  await writeFile(hook, '#!/bin/sh\nexit 0\n')
  await chmod(hook, 0o755)
  execFileSync('git', ['add', 'hook.sh'], { cwd: root })
  execFileSync('git', ['update-index', '--chmod=+x', 'hook.sh'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })
  execFileSync('git', ['config', 'core.filemode', 'false'], { cwd: root })

  await checkCandidate(root, { verify: async () => {} })
  execFileSync('git', ['update-index', '--chmod=-x', 'hook.sh'], { cwd: root })

  assert.notEqual(indexTreeFingerprint(root), await sourceTreeFingerprint(root))
  await assert.rejects(
    () => preCommit(root),
    /staged tree differs from the source tree verified by npm run check/,
  )
})

test('lets Git reject an unmerged prospective tree', async (t) => {
  const root = await repository(t, 'ptc-review-unmerged-tree-')
  const conflicted = path.join(root, 'conflicted.txt')
  await writeFile(conflicted, 'base\n')
  execFileSync('git', ['add', 'conflicted.txt'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=PTC Test', '-c', 'user.email=ptc@example.test',
    'commit', '--quiet', '-m', 'base'], { cwd: root })
  const base = execFileSync('git', ['rev-parse', 'HEAD:conflicted.txt'], {
    cwd: root, encoding: 'utf8',
  }).trim()
  await writeFile(conflicted, 'ours\n')
  const ours = execFileSync('git', ['hash-object', '-w', 'conflicted.txt'], {
    cwd: root, encoding: 'utf8',
  }).trim()
  await writeFile(conflicted, 'theirs\n')
  const theirs = execFileSync('git', ['hash-object', '-w', 'conflicted.txt'], {
    cwd: root, encoding: 'utf8',
  }).trim()
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: root,
    input: `100644 ${base} 1\tconflicted.txt\n100644 ${ours} 2\tconflicted.txt\n100644 ${theirs} 3\tconflicted.txt\n`,
  })

  assert.throws(() => indexTreeFingerprint(root), /unmerged|write-tree/i)
  await assert.rejects(() => sourceTreeFingerprint(root), /unmerged|write-tree/i)
})

test('keeps verification and hook installation explicit', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(packageJson.scripts.prepare, undefined)
  assert.equal(packageJson.scripts['hooks:install'], 'node scripts/review-findings.mjs install-hook')
  assert.doesNotMatch(packageJson.scripts.verify, /review:gate/)
  assert.equal(packageJson.scripts.check, 'node scripts/review-findings.mjs check')
})

test('reuses the invoking npm CLI across forwarded and native environments', () => {
  assert.deepEqual(verificationCommand({
    platform: 'win32',
    execPath: 'X:\\fixture\\runtime\\node.exe',
    npmExecPath: 'X:\\fixture\\runtime\\npm-cli.js',
  }), {
    executable: 'X:\\fixture\\runtime\\node.exe',
    args: ['X:\\fixture\\runtime\\npm-cli.js', 'run', 'verify:check'],
  })
  assert.deepEqual(verificationCommand({ platform: 'win32', npmExecPath: undefined }), {
    executable: 'npm.cmd', args: ['run', 'verify:check'],
  })
  assert.deepEqual(verificationCommand({ platform: 'linux', npmExecPath: undefined }), {
    executable: 'npm', args: ['run', 'verify:check'],
  })
})

test('installs the tracked hook path without replacing another hook owner', async (t) => {
  const root = await repository(t, 'ptc-review-hook-')
  assert.throws(() => installHook(root), /tracked pre-commit hook is missing/)

  await mkdir(path.join(root, '.githooks'))
  await writeFile(path.join(root, '.githooks/pre-commit'), '#!/bin/sh\n')
  await writeFile(path.join(root, '.git/hooks/pre-commit'), '#!/bin/sh\n')
  await writeFile(path.join(root, '.git/hooks/commit-msg'), '#!/bin/sh\n')

  assert.throws(() => installHook(root), /custom hooks: commit-msg, pre-commit/)
  assert.throws(
    () => execFileSync('git', ['config', '--local', '--get', 'core.hooksPath'], { cwd: root }),
  )
  await Promise.all([
    unlink(path.join(root, '.git/hooks/pre-commit')),
    unlink(path.join(root, '.git/hooks/commit-msg')),
  ])

  assert.equal(installHook(root).state, 'installed')
  assert.equal(execFileSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
    cwd: root,
    encoding: 'utf8',
  }).trim(), '.githooks')

  execFileSync('git', ['config', '--local', 'core.hooksPath', 'other-hooks'], { cwd: root })
  assert.throws(() => installHook(root), /without discarding the existing hooks/)
})
