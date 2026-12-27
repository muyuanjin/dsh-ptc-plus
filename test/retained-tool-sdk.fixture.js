// The 0.5.11 export surface, isolated from the real SDK's V8 source identity.
export {
  resolveHostExport, hostToolSdkPackage, jsonSchemaToTs, renderToolsSdk, ToolNotFoundError,
  mountHostPtcRoot, hostExecutionProgramAdmission, hasProgramToolInventory,
  hostProgramToolDefinitions, hostProgramToolDefinition, hostProgramToolSchemas,
  projectHostToolSchema, hostToolExecutor, usesToolRegistryRoots, hostTransportDefinition,
  hostTransportUnreadable, sessionExecutionAvailable, dispatchToolCall
} from '../internal/host-tool-sdk.js'
import { PtcInspectableValue } from '@deepseek-ai/dsh-ptc-runtime'
export const hostBindingValue = value => value instanceof PtcInspectableValue ? value.value : value
