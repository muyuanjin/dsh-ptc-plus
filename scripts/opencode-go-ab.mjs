// Windows owns both the configured route and its credential environment.
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stringify } from 'yaml'
import { loadTasks, main } from './ab-headless-trajectories.mjs'
import {
  parseConfigDump, preflightHeadlessHost, requiredModelRuntime, resolveHeadlessProvider,
  runProcess, withOwnedPath,
} from './headless-host.mjs'

const root = resolve(import.meta.dirname, '..')
const provider = 'opencode-go'

export function pilotOptions(args) {
  const [model, flag] = args
  if (!/^[a-zA-Z0-9][\w./:-]*$/.test(model ?? '') || args.length > 2
    || (flag !== undefined && flag !== '--run')) throw new Error('Expected MODEL [--run]')
  return { model, live: flag === '--run' }
}

export function pilotRoute(rows, model) {
  const source = rows.find(row => row.id === 'llm-pi-ai' && !row.disabled)?.config?.providers?.[provider]
  const selected = source?.models?.find(item => item.id === model)
  if (!selected || source.apiKeyEnv !== 'OPENCODE_GO_API_KEY' || !source.api || !source.baseURL) {
    throw new Error('Expected the selected model and OpenCode Go environment route in the Windows headless profile')
  }
  const endpoint = new URL(source.baseURL)
  if (endpoint.origin !== 'https://opencode.ai' || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash) throw new Error('Expected the public OpenCode Go endpoint')
  return {
    api: source.api, baseURL: source.baseURL, apiKeyEnv: source.apiKeyEnv, models: [selected],
    headers: { 'x-opencode-session': randomUUID() },
  }
}

async function dump(host, env) {
  const result = await runProcess(host.nodeExecutable, [host.dshEntry, '--profile', 'headless', '--dump-config'],
    { cwd: root, env, timeoutMs: 30_000 })
  if (result.code !== 0) throw new Error('Headless profile lookup failed')
  try { return parseConfigDump(result.stdout) } catch { throw new Error('Invalid headless configuration') }
}

async function pilot() {
  if (process.platform !== 'win32') throw new Error('Run with Windows Node from the mounted checkout')
  const { model, live } = pilotOptions(process.argv.slice(2))
  const env = {
    ...process.env, DSH_PTC_AB_PROVIDER: provider, DSH_PTC_AB_MODEL: model,
    DSH_PTC_AB_API_KEY_ENV: 'OPENCODE_GO_API_KEY', DSH_PTC_AB_PROFILE: 'headless',
    DSH_PTC_AB_REPLICATES: '1', DSH_PTC_AB_CONCURRENCY: '1',
  }
  delete env.DSH_PTC_AB_FIXTURE
  const runtime = requiredModelRuntime(env, 'DSH_PTC_AB')
  const host = await preflightHeadlessHost(root)
  const route = pilotRoute(await dump(host, process.env), model)
  const home = await mkdtemp(join(tmpdir(), 'ptc-go-'))
  await withOwnedPath(home, async () => {
    env.DSH_HOME = home
    const rows = await dump(host, env)
    const llm = rows.find(row => row.id === 'llm-pi-ai')
    llm.config = { providers: { [provider]: route } }
    const validated = await resolveHeadlessProvider(rows, { ...runtime, dshEntry: host.dshEntry }, home)
    const patch = [{ id: llm.id, config: { providers: { [provider]: validated.providerConfig } } }]
    await writeFile(join(home, 'profiles', 'headless', 'cordis.patch.yml'), stringify(patch))
    const tasks = await loadTasks(join(root, 'scripts', 'ab-trajectory-tasks.json'))
    const sample = ['package-name', 'runtime-requirement', 'static-import-cell'].map(id => {
      const task = tasks.find(item => item.id === id)
      if (!task) throw new Error('Missing pilot task ' + id)
      return task
    })
    env.DSH_PTC_AB_TASKS_FILE = join(home, 'pilot.json')
    await writeFile(env.DSH_PTC_AB_TASKS_FILE, JSON.stringify(sample))
    await main({ ...env, DSH_PTC_AB_CONFIG_ONLY: '1' })
    if (live) await main({ ...env, DSH_PTC_AB_CONFIG_ONLY: '0' })
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await pilot().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
