import {
  acpPermissionModeFromEnvironment,
  invokeAcpAgent,
  type AcpAgentInvocationResult,
} from "./acp-agent-invocation.js";
import { KIMI_ACP_DESCRIPTOR } from "./harness-adapter/runtime-descriptors.js";

export interface KimiAcpInvocationOptions {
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

export type KimiAcpInvocationResult = AcpAgentInvocationResult;

export async function invokeKimiAcpAgent(
  options: KimiAcpInvocationOptions,
): Promise<KimiAcpInvocationResult> {
  return await invokeAcpAgent({
    ...options,
    adapterType: KIMI_ACP_DESCRIPTOR.adapterType,
    label: KIMI_ACP_DESCRIPTOR.label,
    adapterOptions: {
      // Interactive, as for Antigravity: each session/request_permission goes
      // to Scout's permission supervisor, which continues what the operator's
      // rules and grants allow and asks the operator about the rest. Allow and
      // deny are both answered on the same ACP request. Outside a broker
      // invocation there is no one to ask, so the request is denied.
      // OPENSCOUT_KIMI_PERMISSION_MODE=auto_approve opts a host back into
      // approving everything, unless the policy has a ceiling.
      ...acpPermissionModeFromEnvironment(process.env.OPENSCOUT_KIMI_PERMISSION_MODE),
    },
  });
}
