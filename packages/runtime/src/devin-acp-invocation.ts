import {
  invokeAcpAgent,
  type AcpAgentInvocationResult,
} from "./acp-agent-invocation.js";
import { DEVIN_ACP_DESCRIPTOR } from "./harness-adapter/runtime-descriptors.js";

export interface DevinAcpInvocationOptions {
  sessionId: string;
  poolKey?: string;
  resumeSessionId?: string;
  cwd: string;
  prompt: string;
  captureInitialContext?: () => string | Promise<string>;
  /** Provider-native ACP session id, reported as soon as the session exists. */
  onNativeSession?: (nativeSessionId: string) => Promise<void> | void;
  name?: string;
  timeoutMs?: number;
  hardCeilingMs?: number;
  crewRole?: string;
  adapterOptions?: Record<string, unknown>;
}

export type DevinAcpInvocationResult = AcpAgentInvocationResult;

export async function invokeDevinAcpAgent(
  options: DevinAcpInvocationOptions,
): Promise<DevinAcpInvocationResult> {
  return await invokeAcpAgent({
    ...options,
    adapterType: DEVIN_ACP_DESCRIPTOR.adapterType,
    label: DEVIN_ACP_DESCRIPTOR.label,
    adapterOptions: {
      // Interactive, matching Kimi and Grok ACP: each session/request_permission
      // routes through Scout's permission supervisor instead of auto-approving.
      ...(options.adapterOptions ?? {}),
    },
  });
}
