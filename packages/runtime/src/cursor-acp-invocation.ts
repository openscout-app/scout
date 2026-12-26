import { invokeAcpAgent, type AcpAgentInvocationResult } from "./acp-agent-invocation.js";
import { CURSOR_ACP_DESCRIPTOR } from "./harness-adapter/runtime-descriptors.js";

export interface CursorAcpInvocationOptions {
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
}

export type CursorAcpInvocationResult = AcpAgentInvocationResult;

export async function invokeCursorAcpAgent(
  options: CursorAcpInvocationOptions,
): Promise<CursorAcpInvocationResult> {
  return await invokeAcpAgent({
    ...options,
    adapterType: CURSOR_ACP_DESCRIPTOR.adapterType,
    label: CURSOR_ACP_DESCRIPTOR.label,
    adapterOptions: {
      cursorExtensions: true,
      cursorInteractionMode: "safe_reject",
      permissionMode: "safe_reject",
    },
  });
}
