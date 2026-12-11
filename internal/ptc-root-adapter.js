import { Config, PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { mountHostPtcRoot } from './host-tool-sdk.js'

export { Config }
export const name = 'ptc-plus-tool-registry'
export const inject = ['tools', 'systemPrompt', 'ptcRuntime']

export function apply(ctx, config) {
  const placement = typeof ctx.tools.setHosts === 'function' ? { host: 'bound' } : { environment: 'bound' }
  mountHostPtcRoot(ctx, new PtcToolRegistry(ctx, { name: 'run_code', ...placement, config }))
}
