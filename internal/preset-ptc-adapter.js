import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const NATIVE_PTC = '@deepseek-ai/dsh-tool-registry-ptc'
const ADAPTER = 'dsh-ptc-plus/ptc-root-adapter'
const GROUP = '@deepseek-ai/cordis-plugin-group'

function adaptPlugins(plugins) {
  let changed = false
  const adapted = plugins.map(row => {
    if (row?.name === NATIVE_PTC) {
      changed = true
      return { ...row, name: ADAPTER }
    }
    if (row?.name === GROUP && Array.isArray(row.config)) {
      const config = adaptPlugins(row.config)
      if (config !== row.config) {
        changed = true
        return { ...row, config }
      }
    }
    return row
  })
  return changed ? adapted : plugins
}

function hasAdapter(plugins) {
  return plugins.some(row => row?.name === ADAPTER
    || row?.name === GROUP && Array.isArray(row.config) && hasAdapter(row.config))
}

/** Derive public preset declarations while their raw Loader configuration stays owned by DSH. */
export function createPresetPtcAdapter(ctx) {
  const adapted = new Set()
  let closed = false
  let removeHook
  let entry
  if (typeof ctx.registry?.get === 'function') {
    try {
      entry = require.resolve('@deepseek-ai/dsh-agent-preset')
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
    }
  }
  const ready = entry === undefined ? undefined : (async () => {
    const { default: AgentPreset } = await import(pathToFileURL(entry).href)
    if (closed) return
    removeHook = ctx.on('internal/config', (fiber, next) => {
      const config = next()
      if (fiber.runtime?.callback !== AgentPreset || !Array.isArray(config?.plugins)) return config
      const plugins = adaptPlugins(config.plugins)
      if (plugins === config.plugins) return config
      const result = { ...config, plugins }
      adapted.add(fiber)
      return result
    }, { global: true, prepend: true })
    const fibers = [...(ctx.registry.get(AgentPreset)?.fibers ?? [])]
    for (const fiber of fibers) {
      if (closed) return
      // Pending declarations will pass through the hook on their first activation.
      if (fiber.uid === null || !Array.isArray(fiber.effectiveConfig?.plugins)) continue
      if (adaptPlugins(fiber.effectiveConfig.plugins) === fiber.effectiveConfig.plugins) continue
      await fiber.restart()
    }
  })()
  return {
    ready,
    async dispose() {
      closed = true
      removeHook?.()
      // A failed activation still needs to withdraw any declarations it published.
      await ready?.catch(() => {})
      const failures = []
      for (const fiber of adapted) {
        try {
          if (fiber.uid !== null && Array.isArray(fiber.effectiveConfig?.plugins)
            && hasAdapter(fiber.effectiveConfig.plugins)) await fiber.restart()
          adapted.delete(fiber)
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'ptc-plus: preset declaration restoration failed')
    },
  }
}
