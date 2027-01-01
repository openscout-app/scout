import {
  invokeAcpAgent,
  type AcpAgentInvocationResult,
} from "./acp-agent-invocation.js";
import { GROK_ACP_DESCRIPTOR } from "./harness-adapter/runtime-descriptors.js";

export interface GrokAcpInvocationOptions {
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

export type GrokAcpInvocationResult = AcpAgentInvocationResult;

export async function invokeGrokAcpAgent(
  options: GrokAcpInvocationOptions,
): Promise<GrokAcpInvocationResult> {
  return await invokeAcpAgent({
    ...options,
    adapterType: GROK_ACP_DESCRIPTOR.adapterType,
    label: GROK_ACP_DESCRIPTOR.label,
    // Interactive. A session/request_permission is raised to the operator and
    // answered with the ACP result.
  });
}
