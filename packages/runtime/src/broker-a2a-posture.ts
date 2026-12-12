import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  SANDBOX_PROVIDER_IDS,
  type AgentDefinition,
  type AgentEndpoint,
  type AgentExecutionPosture,
  type AgentExposureScope,
  type AgentHarness,
  type InvocationExecutionPreference,
  type InvocationRequest,
} from "@openscout/protocol";

import type { SandboxManager } from "./sandbox/manager.js";

export interface A2APostureCapabilities {
  targetHarness?: AgentHarness | string;
  hasEnforcedSandbox: boolean;
  hasGitWorkspace: boolean;
}

export type A2APostureExecutionDecision =
  | {
      enforceable: true;
      execution: InvocationExecutionPreference;
      enforcementSummary: string;
    }
  | {
      enforceable: false;
      reason: string;
    };

/**
 * Compile an A2A `AgentExecutionPosture` into concrete `InvocationExecutionPreference`
 * constraints enforced by `BrokerLocalInvocationService` and `BrokerLocalEndpointResolver`.
 *
 * Fail-closed: if the target harness or host cannot natively enforce the requested
 * posture in an isolated session, returns `{ enforceable: false, reason }` so remote
 * dispatch refuses with JSON-RPC `-32005` instead of silently running unrestricted.
 */
export function resolveA2APostureExecution(
  posture: AgentExecutionPosture,
  capabilities: A2APostureCapabilities,
  options: {
    inboundScope?: Exclude<AgentExposureScope, "machine">;
    workloadId?: string;
    operatorApproved?: boolean;
    approvalId?: string;
  } = {},
): A2APostureExecutionDecision {
  const harness = typeof capabilities.targetHarness === "string"
    ? capabilities.targetHarness.trim().toLowerCase()
    : "";
  // Remote non-auto or external (team/global) A2A work always runs in a fresh isolated session.
  const isolateSession =
    posture !== "auto"
    || options.inboundScope === "team"
    || options.inboundScope === "global";
  const baseExecution: InvocationExecutionPreference = {
    ...(isolateSession ? { session: "new" as const } : {}),
    ...(options.inboundScope ? { executionMode: "workload" as const } : {}),
    ...(options.workloadId ? { workload: `a2a:${options.workloadId}` } : {}),
  };

  switch (posture) {
    case "auto":
      return {
        enforceable: true,
        execution: baseExecution,
        enforcementSummary: "Explicit 'auto' posture: runs with target agent's configured execution policy.",
      };

    case "read-only": {
      if (harness !== "codex") {
        return {
          enforceable: false,
          reason: `Posture 'read-only' requires native Codex read-only sandbox enforcement; target harness '${harness || "unknown"}' cannot enforce read-only.`,
        };
      }
      return {
        enforceable: true,
        execution: {
          ...baseExecution,
          session: "new",
          harness: "codex",
          permissionProfile: "observe",
        },
        enforcementSummary: "Enforced via isolated Codex read-only sandbox + on-request approval (permissionProfile='observe').",
      };
    }

    case "approve-on-effect": {
      if (options.operatorApproved === true && typeof options.approvalId === "string" && options.approvalId.trim().length > 0) {
        return {
          enforceable: true,
          execution: {
            ...baseExecution,
            session: "new",
          },
          enforcementSummary: `Operator-approved 'approve-on-effect' execution in an isolated fresh session (approval ${options.approvalId.trim()}).`,
        };
      }
      return {
        enforceable: false,
        reason: "Posture 'approve-on-effect' requires explicit local operator approval before execution.",
      };
    }

    case "sandboxed": {
      if (!capabilities.hasEnforcedSandbox) {
        return {
          enforceable: false,
          reason: "Posture 'sandboxed' requires a configured non-host container or VM SandboxManager provider.",
        };
      }
      if (!capabilities.hasGitWorkspace) {
        return {
          enforceable: false,
          reason: "Posture 'sandboxed' requires the target agent to bind to a Git repository workspace.",
        };
      }
      if (harness && harness !== "codex" && harness !== "claude") {
        return {
          enforceable: false,
          reason: `Posture 'sandboxed' supports 'codex' or 'claude' inside enforced sandboxes; target harness is '${harness}'.`,
        };
      }
      return {
        enforceable: true,
        execution: {
          ...baseExecution,
          session: "new",
          placement: "sandboxed",
          permissionProfile: "external_sandbox",
          sandbox: {
            require: {
              boundary: ["container", "vm", "remote_vm"],
            },
          },
        },
        enforcementSummary: "Enforced via isolated container/VM sandbox (placement='sandboxed', permissionProfile='external_sandbox').",
      };
    }
  }
}

/**
 * Executor-level enforcement check run on the ACTUAL selected local endpoint
 * right before `executeOnEndpoint` launches. Prevents posture downgrade if
 * endpoint resolution yields an incompatible harness, sandbox, or approval policy.
 */
export function assertEnforcedA2APostureOnEndpoint(
  invocation: InvocationRequest,
  endpoint: AgentEndpoint | undefined,
): void {
  const inboundScope = typeof invocation.metadata?.a2aInboundScope === "string"
    ? invocation.metadata.a2aInboundScope
    : undefined;
  if (!inboundScope || inboundScope === "machine") return;

  const posture = typeof invocation.metadata?.a2aExecutionPosture === "string"
    ? (invocation.metadata.a2aExecutionPosture as AgentExecutionPosture)
    : undefined;
  if (!posture || posture === "auto") return;

  if (posture === "sandboxed") {
    throw new Error("A2A posture 'sandboxed' cannot fall back to a local host endpoint.");
  }

  if (!endpoint) {
    throw new Error(`A2A posture '${posture}' requires an isolated enforced endpoint; none could be provisioned.`);
  }

  const sandbox = typeof endpoint.metadata?.sandbox === "string" ? endpoint.metadata.sandbox : undefined;
  const approvalPolicy = typeof endpoint.metadata?.approvalPolicy === "string" ? endpoint.metadata.approvalPolicy : undefined;
  const approvalRequired = approvalPolicy === "on-request" || approvalPolicy === "untrusted";

  if (posture === "read-only") {
    if (endpoint.harness !== "codex" || sandbox !== "read-only" || !approvalRequired) {
      throw new Error(
        `A2A posture 'read-only' was not enforced on selected endpoint '${endpoint.id}' (harness=${endpoint.harness}, sandbox=${sandbox ?? "none"}, approvalPolicy=${approvalPolicy ?? "none"}). Execution refused.`,
      );
    }
    return;
  }

  if (posture === "approve-on-effect") {
    const approved = invocation.metadata?.a2aOperatorApproved === true;
    const approvalId = typeof invocation.metadata?.a2aApprovalId === "string"
      ? invocation.metadata.a2aApprovalId.trim()
      : "";
    if (!approved || !approvalId) {
      throw new Error(
        "A2A posture 'approve-on-effect' requires explicit local operator approval before execution. Execution refused.",
      );
    }
    return;
  }
}

export function sandboxManagerHasEnforcedProvider(sandboxManager: SandboxManager | null | undefined): boolean {
  if (!sandboxManager) return false;
  try {
    const nonHostProviderRegistered = SANDBOX_PROVIDER_IDS.some(
      (id) => id !== "host" && Boolean(sandboxManager.getProvider(id)),
    );
    if (!nonHostProviderRegistered) return false;
    const profiles = sandboxManager.listProfiles();
    return Object.values(profiles).some(
      (profile) => profile.provider !== "host" && Boolean(sandboxManager.getProvider(profile.provider)),
    );
  } catch {
    return false;
  }
}

export function inspectAgentA2APostureCapabilities(input: {
  agent?: AgentDefinition;
  endpoints: AgentEndpoint[];
  sandboxManager?: SandboxManager | null;
}): A2APostureCapabilities {
  const endpoint = input.endpoints.find((candidate) => candidate.state !== "offline") ?? input.endpoints[0];
  const metaHarness = typeof input.agent?.metadata?.harness === "string"
    ? input.agent.metadata.harness
    : (typeof input.agent?.metadata?.defaultHarness === "string" ? input.agent.metadata.defaultHarness : undefined);
  const targetHarness = endpoint?.harness ?? metaHarness;
  const projectRoot = endpoint?.projectRoot
    ?? (typeof input.agent?.metadata?.projectRoot === "string" ? input.agent.metadata.projectRoot : undefined);
  const hasGitWorkspace = Boolean(projectRoot && existsSync(join(projectRoot, ".git")));

  return {
    targetHarness,
    hasEnforcedSandbox: sandboxManagerHasEnforcedProvider(input.sandboxManager),
    hasGitWorkspace,
  };
}
