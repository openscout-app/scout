import {
  invokeAcpAgent,
  type AcpAgentInvocationResult,
} from "./acp-agent-invocation.js";

export interface KimiAcpInvocationOptions {
  sessionId: string;
  poolKey?: string;
  resumeSessionId?: string;
  cwd: string;
  prompt: string;
  /** Provider-native ACP session id, reported as soon as the session exists. */
  onNativeSession?: (nativeSessionId: string) => Promise<void> | void;
  name?: string;
  timeoutMs?: number;
  hardCeilingMs?: number;
  crewRole?: string;
}

export type KimiAcpInvocationResult = AcpAgentInvocationResult;

export async function invokeKimiAcpAgent(
  options: KimiAcpInvocationOptions,
): Promise<KimiAcpInvocationResult> {
  return await invokeAcpAgent({
    ...options,
    adapterType: "kimi-acp",
    label: "Kimi Code ACP",
    adapterOptions: {
      // The ACP adapter resolves Kimi permission requests itself (selecting
      // an offered allow option, or cancelling if none exists), so Scout's
      // permission supervisor and the operator never see them. Without it
      // Kimi waits on its first tool call.
      permissionMode: "auto_approve",
    },
  });
}
