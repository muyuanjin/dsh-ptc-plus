import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { mountHostPtcRoot } from '../internal/host-tool-sdk.js'
import { provideSandboxPolicyFixture, provideWorkingDirectoryFixture } from './host-service-fixture.js'

export function attachNativeExecutor(ctx) {
  return ctx.tools.setRoot(new NativeToolRegistry())
}

export function attachPtcExecutor(ctx, config = {}) {
  provideSandboxPolicyFixture(ctx)
  provideWorkingDirectoryFixture(ctx)
  return mountHostPtcRoot(ctx, new PtcToolRegistry(ctx, { name: 'run_code', config }))
}

/**
 * Dispatch one call through the selected executor and return that call's settlement.
 *
 * The registry delegates a whole batch and reports one settlement per call, so a fixture
 * that dispatches a single call asks for a batch of one and reads that call's result. The
 * returned shape is the one the executor settled: `{ isError, content, value, error }`.
 */
export async function runTool(ctx, call) {
  // A batch call is the assistant's own call block: the registry reads `id` and parses
  // `arguments` as text, so a fixture that hands over an object or a `callId` key produces
  // an execution with no identity — and the nested dispatch record it writes is then
  // rejected as unencodable.
  const batch = await ctx.tools.execute({
    agent: call.agent,
    toolStep: call.toolStep ?? (call.agent && ToolStep.capture(ctx.tools, call.agent)),
    signal: call.signal,
    calls: [{ id: call.callId, name: call.name,
      arguments: JSON.stringify(call.arguments ?? {}) }],
  })
  return batch.results[0]?.result
}
