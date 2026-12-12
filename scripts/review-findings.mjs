import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { npmCliCommand } from './npm-cli.mjs'
import { documentationChanges, verifyDocumentation } from './documentation-check.mjs'

const VERIFICATION_PROOF = 'review-findings/verified-tree'
const REVIEW_STATE_LOCK = 'review-findings/state.lock'
const REVIEW_LOCK_RETRY_MS = 25
const REVIEW_LOCK_TIMEOUT_MS = 30_000
// Windows-hosted checkouts can still hold a just-written review-state directory
// open when removal starts, so every recursive removal retries the documented
// sharing violations (EBUSY, EMFILE, ENFILE, ENOTEMPTY, EPERM) instead of
// failing a review command that already completed its state change.
const REVIEW_REMOVAL_OPTIONS = Object.freeze({ recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
function git(root, args, { allowFailure = false, env, replaceEnv = false, input } = {}) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    ...(env === undefined ? {} : { env: replaceEnv ? env : { ...process.env, ...env } }),
    ...(input === undefined ? {} : { input }),
  })
  if (result.status === 0) return result.stdout.trim()
  if (allowFailure) return undefined
  const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`
  throw new Error(`git ${args.join(' ')} failed: ${detail}`)
}

function gitBytes(root, args, { env } = {}) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: null,
    maxBuffer: 64 * 1024 * 1024,
    ...(env === undefined ? {} : { env }),
  })
  if (result.status === 0) return result.stdout
  const detail = result.stderr.toString('utf8').trim() || `exit ${result.status}`
  throw new Error(`git ${args.join(' ')} failed: ${detail}`)
}

function splitGitRecords(bytes) {
  const records = []
  let start = 0
  for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
    if (end > start) records.push(bytes.subarray(start, end))
    start = end + 1
  }
  return records
}

function joinGitRecords(records) {
  return Buffer.concat(records.flatMap(record => [record, Buffer.from([0])]))
}

function gitRelativePath(root, absolute) {
  return path.relative(root, absolute).split(path.sep).join('/')
}

function relativeGitPath(from, absolute) {
  return path.relative(from, absolute).split(path.sep).join('/')
}

function gitConfigPath(value) {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    .replaceAll('\n', '\\n').replaceAll('\t', '\\t').replaceAll('\b', '\\b')}"`
}

function gitPathKey(record) {
  return record.toString('base64')
}

async function exists(filename) {
  try {
    await stat(filename)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

function verificationProofPath(root) {
  return path.resolve(root, git(root, ['rev-parse', '--git-path', VERIFICATION_PROOF]))
}

function reviewStateLockPath(root) {
  return path.resolve(root, git(root, ['rev-parse', '--git-path', REVIEW_STATE_LOCK]))
}

async function acquireReviewStateLock(root, options = {}) {
  const lockPath = reviewStateLockPath(root)
  const ownerPath = path.join(lockPath, 'owner')
  const token = randomUUID()
  const started = Date.now()
  const timeoutMs = options.lockTimeoutMs ?? REVIEW_LOCK_TIMEOUT_MS
  const retryMs = options.lockRetryMs ?? REVIEW_LOCK_RETRY_MS
  await mkdir(path.dirname(lockPath), { recursive: true })
  while (true) {
    try {
      await mkdir(lockPath)
      try {
        await writeFile(ownerPath, `${JSON.stringify({ pid: process.pid, token })}\n`)
      } catch (error) {
        await rm(lockPath, REVIEW_REMOVAL_OPTIONS)
        throw error
      }
      return async () => {
        let owner
        try {
          owner = JSON.parse(await readFile(ownerPath, 'utf8'))
        } catch {
          owner = undefined
        }
        if (owner?.token === token) await rm(lockPath, REVIEW_REMOVAL_OPTIONS)
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (Date.now() - started >= timeoutMs) {
        throw new Error('another review-state operation is still running; if it crashed, confirm no review command is active, remove the exact Git metadata state.lock directory, and retry')
      }
      await delay(retryMs)
    }
  }
}

async function withReviewStateLock(root, operation, options = {}) {
  const release = await acquireReviewStateLock(root, options)
  try {
    return await operation()
  } finally {
    await release()
  }
}

function sourceHead(root) {
  return git(root, ['rev-parse', 'HEAD'], { allowFailure: true }) ?? 'unborn'
}

export async function sourceTreeSnapshot(root, { base, checkWhitespace = false } = {}) {
  indexTreeFingerprint(root)
  // One tagged inventory retains raw filename bytes and distinguishes cached,
  // missing, untracked and deliberately unmaterialized worktree entries.
  const inventory = splitGitRecords(gitBytes(root, [
    'ls-files', '--cached', '--deleted', '--others', '--exclude-standard', '-t', '-z',
  ]))
  const skipWorktreePaths = new Set(inventory.filter(record => record[0] === 0x53)
    .map(record => gitPathKey(record.subarray(2))))
  const missingPaths = inventory.filter(record => record[0] === 0x52)
    .map(record => record.subarray(2)).filter(relative => !skipWorktreePaths.has(gitPathKey(relative)))
  const missingPathKeys = new Set(missingPaths.map(gitPathKey))
  const sourcePaths = inventory.map(record => record.subarray(2)).filter(relative => {
    const key = gitPathKey(relative)
    return !missingPathKeys.has(key) && !skipWorktreePaths.has(key)
  })
  // Rename detection would hide a staged rename's old path, leaving it in the scratch tree.
  const removedPaths = new Map(splitGitRecords(gitBytes(root, [
    'diff', '--cached', '--no-renames', '--diff-filter=D', '--name-only', '-z',
  ])).map(relative => [gitPathKey(relative), relative]))
  for (const relative of missingPaths) removedPaths.set(gitPathKey(relative), relative)
  const metadataDirectory = path.resolve(root, git(root, [
    'rev-parse', '--path-format=relative', '--git-path', 'review-findings/tmp',
  ]))
  await mkdir(metadataDirectory, { recursive: true })
  const directory = await mkdtemp(path.join(metadataDirectory, 'tree-'))
  const scratchGitDirectory = path.join(directory, 'git')
  const scratchObjects = path.join(scratchGitDirectory, 'objects')
  // Git exports GIT_INDEX_FILE (and the other repository variables) to hooks:
  // a partially staged commit exports `.git/index`, and `git commit --only`
  // exports its temporary next index. The scratch tree must never write through
  // the caller's index, so every scratch command runs without those variables.
  // Reading the prospective index stays outside this environment, because that
  // fingerprint must observe exactly the index Git prepared for the commit.
  const scratchEnvironment = { ...process.env }
  for (const name of [
    'GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR',
  ]) delete scratchEnvironment[name]
  // Explicit Git paths also cross command forwarders that omit custom
  // environment variables. Git owns the scratch index and canonical objects.
  const scratchCommand = (args, options) => git(root, [
    '--git-dir', gitRelativePath(root, scratchGitDirectory),
    '--work-tree', '.',
    '--literal-pathspecs',
    ...args,
  ], { ...options, env: scratchEnvironment, replaceEnv: true })
  const scratchBytes = (args) => gitBytes(root, [
    '--git-dir', gitRelativePath(root, scratchGitDirectory),
    '--work-tree', '.',
    '--literal-pathspecs',
    ...args,
  ], { env: scratchEnvironment })
  try {
    const objectFormat = git(root, ['rev-parse', '--show-object-format'])
    const originalConfig = path.resolve(root, git(root, ['rev-parse', '--git-path', 'config']))
    const worktreeConfig = path.resolve(root, git(root, ['rev-parse', '--git-path', 'config.worktree']))
    const configIncludes = [originalConfig]
    if (await exists(worktreeConfig)) configIncludes.push(worktreeConfig)
    const originalObjects = path.resolve(root, git(root, ['rev-parse', '--git-path', 'objects']))
    // This short-lived object store needs no template, hooks or branch refs.
    // Write its documented administrative layout once instead of starting Git
    // repeatedly to initialize and configure it.
    await mkdir(path.join(scratchObjects, 'info'), { recursive: true })
    await mkdir(path.join(scratchGitDirectory, 'refs'))
    await mkdir(path.join(scratchGitDirectory, 'info'))
    await writeFile(path.join(scratchGitDirectory, 'HEAD'), 'ref: refs/heads/fingerprint\n')
    await writeFile(path.join(scratchGitDirectory, 'config'),
      `[core]\nrepositoryformatversion = ${objectFormat === 'sha1' ? 0 : 1}\n`
      + (objectFormat === 'sha1' ? '' : `[extensions]\nobjectformat = ${objectFormat}\n`)
      + configIncludes.map(config => `[include]\npath = ${gitConfigPath(relativeGitPath(scratchGitDirectory, config))}\n`).join('')
      + '[core]\nbare = false\n')
    const attributes = path.resolve(root, git(root, ['rev-parse', '--git-path', 'info/attributes']))
    if (await exists(attributes)) await writeFile(path.join(scratchGitDirectory, 'info/attributes'), await readFile(attributes))
    await writeFile(
      path.join(scratchObjects, 'info', 'alternates'),
      `${relativeGitPath(scratchObjects, originalObjects)}\n`,
    )
    const headTree = git(root, ['rev-parse', 'HEAD^{tree}'], { allowFailure: true })
    scratchCommand(headTree === undefined ? ['read-tree', '--empty'] : ['read-tree', headTree])
    if (removedPaths.size > 0) {
      scratchCommand(['update-index', '--force-remove', '-z', '--stdin'], {
        input: joinGitRecords([...removedPaths.values()]),
      })
    }
    if (sourcePaths.length > 0) {
      scratchCommand([
        'add', '--all', '--force', '--pathspec-from-file=-', '--pathspec-file-nul',
      ], { input: joinGitRecords(sourcePaths) })
    }
    const fingerprint = scratchCommand(['write-tree'])
    if (checkWhitespace) {
      if (base === undefined) throw new Error('candidate whitespace validation requires a base commit')
      scratchCommand(['diff-tree', '--check', '-r', base, fingerprint])
    }
    const entries = splitGitRecords(scratchBytes(['ls-tree', '-r', '-z', '--full-tree', fingerprint])).map((record) => {
      const separator = record.indexOf(0x09)
      if (separator < 0) throw new Error('source tree entry is malformed')
      return Object.freeze({
        identity: record.subarray(0, separator).toString('ascii'),
        path: record.subarray(separator + 1),
      })
    })
    return { fingerprint, entries }
  } finally {
    await rm(directory, REVIEW_REMOVAL_OPTIONS)
  }
}

export async function sourceTreeFingerprint(root) {
  return (await sourceTreeSnapshot(root)).fingerprint
}

export function indexTreeFingerprint(root) {
  return git(root, ['write-tree'])
}


function headEntries(root, head) {
  return splitGitRecords(gitBytes(root, ['ls-tree', '-r', '-z', '--full-tree', head])).map(record => {
    const separator = record.indexOf(0x09)
    return { identity: record.subarray(0, separator).toString('ascii'), path: record.subarray(separator + 1) }
  })
}

export function reviewRequired(previous, current) {
  const before = new Map(previous.map(entry => [entry.path.toString('hex'), entry]))
  for (const entry of current) {
    const key = entry.path.toString('hex')
    const old = before.get(key)
    before.delete(key)
    if (old?.identity === entry.identity) continue
    const name = entry.path.toString()
    if (!Buffer.from(name).equals(entry.path) || !entry.identity.startsWith('100644 blob ')
      || (old && !old.identity.startsWith('100644 blob '))) return true
    if (/^(?:README(?:\.en)?\.md|docs\/(?:README|installation|user-bindings(?:\.en)?)\.md|docs\/releases\/v[\d.]+\.md)$/.test(name)) continue
    if (!old && /^test\/[\w.-]+\.test\.js$/.test(name)) continue
    return true
  }
  return before.size > 0
}

async function candidate(root) {
  const head = sourceHead(root)
  if (head === 'unborn') throw new Error('the review gate requires a commit at HEAD')
  const snapshot = await sourceTreeSnapshot(root)
  if (sourceHead(root) !== head) throw new Error('HEAD changed during snapshot')
  return { head, fingerprint: snapshot.fingerprint, required: reviewRequired(headEntries(root, head), snapshot.entries) }
}

function reviewFile(root) {
  return path.join(path.dirname(verificationProofPath(root)), 'independent-review.json')
}

async function save(file, value) {
  const temporary = file + '.' + randomUUID()
  await writeFile(temporary, JSON.stringify(value) + '\n')
  await rename(temporary, file)
}

export function beginReview(root) {
  return withReviewStateLock(root, async () => {
    const current = await candidate(root)
    const review = { ...current, id: randomUUID() }
    await save(reviewFile(root), review)
    return review
  })
}

function matches(record, current) {
  return record?.head === current.head && record.fingerprint === current.fingerprint
}

function cleanReport(report, id) {
  if (typeof report !== 'string' || !id) return false
  const lines = report.trim().split(/\r?\n/).filter(line => line.trim())
  return lines.length >= 3 && lines[0] === 'REVIEW ' + id
    && lines.at(-1) === 'VERDICT: NO FINDINGS'
    && !lines.slice(1, -1).some(line => /^\s*(?:VERDICT:|REVIEW )/i.test(line))
}

export function recordReview(root, report) {
  return withReviewStateLock(root, async () => {
    const file = reviewFile(root)
    const review = JSON.parse(await readFile(file, 'utf8'))
    if (report?.trim().split(/\r?\n/, 1)[0] !== 'REVIEW ' + review.id) {
      throw new Error('no matching review ID. Current review is unchanged')
    }
    await rm(file)
    if (review.report || !cleanReport(report, review.id) || !matches(review, await candidate(root))) {
      throw new Error('no matching clean report for this candidate. Restart with npm run review:start')
    }
    await save(file, { ...review, report })
  })
}

export async function checkCandidate(root, { verify = verifyCandidate, forceFull = false } = {}) {
  const proof = verificationProofPath(root)
  const current = await candidate(root)
  await rm(proof, { force: true })
  const verification = await verify(root, { forceFull, expected: current })
  return withReviewStateLock(root, async () => {
    if (current.head !== sourceHead(root)) throw new Error('HEAD changed during deterministic verification')
    if (!matches(current, await candidate(root))) throw new Error('source tree changed during deterministic verification')
    await save(proof, { ...current, verification })
    return { ...current, proof, verification }
  })
}

export function preCommit(root) {
  return withReviewStateLock(root, async () => {
    const proof = verificationProofPath(root)
    if (!await exists(proof)) throw new Error('no review verification proof exists. Run npm run check')
    let expected
    try {
      expected = JSON.parse(await readFile(proof, 'utf8'))
    } catch {
      throw new Error('verification proof is malformed')
    }
    if (!expected?.head || !expected.fingerprint || typeof expected.required !== 'boolean') {
      throw new Error('verification proof is malformed or obsolete. Run npm run check')
    }
    const current = await candidate(root)
    if (current.head !== expected.head) throw new Error('HEAD moved after npm run check')
    if (!matches(expected, current)) throw new Error('source tree changed after npm run check')
    if (indexTreeFingerprint(root) !== current.fingerprint) throw new Error('staged tree differs from the source tree verified by npm run check')
    if (current.required) {
      const file = reviewFile(root)
      const review = await exists(file) && JSON.parse(await readFile(file, 'utf8'))
      if (!matches(review, current) || !cleanReport(review.report, review.id)) {
        throw new Error('independent review required. Run npm run review:start')
      }
    }
    if (sourceHead(root) !== current.head || indexTreeFingerprint(root) !== current.fingerprint) {
      throw new Error('HEAD or index changed during pre-commit')
    }
    return { state: 'verified' }
  })
}

export function installHook(root) {
  const inside = git(root, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true })
  if (inside !== 'true') return Object.freeze({ state: 'skipped' })
  const configured = git(root, ['config', '--get', 'core.hooksPath'], { allowFailure: true })
  if (configured !== undefined && configured !== '.githooks') {
    throw new Error(`core.hooksPath is already ${JSON.stringify(configured)}; install .githooks without discarding the existing hooks`)
  }
  const hookPaths = ['pre-commit'].map((name) => path.join(root, `.githooks/${name}`))
  for (const hookPath of hookPaths) {
    if (!existsSync(hookPath)) throw new Error(`tracked ${path.basename(hookPath)} hook is missing at ${hookPath}`)
    chmodSync(hookPath, 0o755)
  }
  if (configured === undefined) {
    const defaultHooksDirectory = path.resolve(root, git(root, ['rev-parse', '--git-path', 'hooks']))
    const customHooks = existsSync(defaultHooksDirectory)
      ? readdirSync(defaultHooksDirectory, { withFileTypes: true })
          .filter(entry => !entry.name.endsWith('.sample') && (entry.isFile() || entry.isSymbolicLink()))
          .map(entry => entry.name)
          .sort()
      : []
    if (customHooks.length > 0) {
      throw new Error(`default Git hooks directory already contains custom hooks: ${customHooks.join(', ')}`)
    }
    git(root, ['config', '--local', 'core.hooksPath', '.githooks'])
  }
  return Object.freeze({ state: 'installed' })
}

function option(args, name) {
  const index = args.indexOf(name)
  return index < 0 ? undefined : args[index + 1]
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  const root = path.resolve(option(args, '--root') ?? '.')
  switch (command) {
    case 'install-hook': return installHook(root)
    case 'docs': return verifyCandidate(root, { documentationOnly: true })
    case 'pre-commit': return preCommit(root)
    case 'start': {
      const { id, head, fingerprint } = await beginReview(root)
      console.log('REVIEW', id)
      console.log('HEAD', head, 'tree', fingerprint)
      return
    }
    case 'record': return recordReview(root, await readFile(args[0], 'utf8'))
    case 'check': {
      const result = await checkCandidate(root, { forceFull: args.includes('--full') })
      console.log('Verified', result.fingerprint, result.required ? 'independent review required' : 'review exempt')
      return
    }
    default: throw new Error('unknown review command')
  }
}

export function verificationCommand(options = {}) {
  // The commit gate runs the semantic-evidence tier plus the static checks; the
  // complete behavioral gate (whole backend inventory and the browser suites)
  // stays behind `npm run verify` for CI and release preparation.
  return npmCliCommand(['run', 'verify:check'], options)
}

function runVerification(root) {
  const command = verificationCommand()
  const result = spawnSync(command.executable, command.args, { cwd: root, stdio: 'inherit' })
  if (result.error !== undefined) throw new Error(`cannot start npm run verify: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`npm run verify failed with exit ${result.status}`)
}

export async function verifyCandidate(root, { documentationOnly = false, forceFull = false, full = runVerification, expected } = {}) {
  if (forceFull) {
    if (documentationOnly) throw new Error('documentation-only and full verification cannot be selected together')
    console.log('Verification scope: full (explicit request)')
    await full(root)
    return { kind: 'full' }
  }
  const head = sourceHead(root)
  const snapshot = await sourceTreeSnapshot(root)
  if (expected && !matches(expected, { head, fingerprint: snapshot.fingerprint })) {
    throw new Error('candidate changed before verification classification')
  }
  const previous = head === 'unborn' ? [] : headEntries(root, head)
  const files = head === 'unborn' ? undefined : documentationChanges(previous, snapshot.entries)
  if (files === undefined) {
    if (documentationOnly) throw new Error('documentation verification requires only ordinary Markdown changes under docs/ or the four root documentation entries')
    console.log('Verification scope: full')
    await full(root)
    return { kind: 'full' }
  }
  console.log(`Verification scope: documentation (${files.length} changed files)`)
  const checked = await sourceTreeSnapshot(root, { base: head, checkWhitespace: true })
  if (checked.fingerprint !== snapshot.fingerprint) throw new Error('source tree changed during documentation classification')
  const result = await verifyDocumentation(root, {
    files,
    inventory: snapshot.entries.filter(entry => entry.identity.startsWith('100644 blob ')).map(entry => entry.path.toString('utf8')),
  })
  console.log(`Documentation references passed: ${result.documents} changed or referring documents`)
  return result
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`review-findings: ${error.message}`)
    process.exitCode = 1
  })
}
