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
} from "@openscout/protocol";

import type { SandboxManager } from "./sandbox/manager.js";

export interface A2APostureCapabilities {
  targetHarness?: AgentHarness | string;
  hasEnforcedSandbox: boolean;
  hasGitWorkspace: boolean;
  hasManagedPermissionHandler: boolean;
  /** True when the target endpoint explicitly enforces read-only execution natively. */
  supportsReadOnly?: boolean;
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
 * constraints enforced by `BrokerLocalInvocationService`.
 *
 * Fail-closed: if the local host/harness cannot genuinely enforce the requested
 * posture, returns `{ enforceable: false, reason }` so remote dispatch refuses
 * with JSON-RPC `-32005` instead of silently running unrestricted.
 */
export function resolveA2APostureExecution(
  posture: AgentExecutionPosture,
  capabilities: A2APostureCapabilities,
  options: { inboundScope?: Exclude<AgentExposureScope, "machine">; workloadId?: string } = {},
): A2APostureExecutionDecision {
  const harness = typeof capabilities.targetHarness === "string"
    ? capabilities.targetHarness.trim().toLowerCase()
    : "";
  const isolateSession = options.inboundScope === "team" || options.inboundScope === "global" || posture === "sandboxed";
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
      const nativeReadOnly = harness === "codex" || capabilities.supportsReadOnly === true;
      if (!nativeReadOnly) {
        return {
          enforceable: false,
          reason: `Posture 'read-only' requires a harness with native read-only sandbox enforcement (e.g. codex); target harness '${harness || "unknown"}' cannot enforce read-only.`,
        };
      }
      return {
        enforceable: true,
        execution: {
          ...baseExecution,
          permissionProfile: "observe",
          ...(harness === "codex" ? { harness: "codex" as const } : {}),
        },
        enforcementSummary: "Enforced via native read-only sandbox + on-request approval (permissionProfile='observe').",
      };
    }

    case "approve-on-effect": {
      const nativeCodexApproval = harness === "codex";
      if (!capabilities.hasManagedPermissionHandler && !nativeCodexApproval) {
        return {
          enforceable: false,
          reason: `Posture 'approve-on-effect' requires either an active broker managed-permission handler or Codex on-request approval; neither is active for harness '${harness || "unknown"}'.`,
        };
      }
      return {
        enforceable: true,
        execution: {
          ...baseExecution,
          permissionProfile: "workspace_write",
        },
        enforcementSummary: nativeCodexApproval
          ? "Enforced via workspace-write sandbox + on-request approval (permissionProfile='workspace_write')."
          : "Enforced via broker managed-permission handler + workspace_write profile.",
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
  hasManagedPermissionHandler: boolean;
}): A2APostureCapabilities {
  const endpoint = input.endpoints.find((candidate) => candidate.state !== "offline") ?? input.endpoints[0];
  const metaHarness = typeof input.agent?.metadata?.harness === "string"
    ? input.agent.metadata.harness
    : (typeof input.agent?.metadata?.defaultHarness === "string" ? input.agent.metadata.defaultHarness : undefined);
  const targetHarness = endpoint?.harness ?? metaHarness;
  const projectRoot = endpoint?.projectRoot
    ?? (typeof input.agent?.metadata?.projectRoot === "string" ? input.agent.metadata.projectRoot : undefined);
  const hasGitWorkspace = Boolean(projectRoot && existsSync(join(projectRoot, ".git")));
  const supportsReadOnly = endpoint?.metadata?.supportsReadOnly === true
    || input.agent?.metadata?.supportsReadOnly === true;

  return {
    targetHarness,
    hasEnforcedSandbox: sandboxManagerHasEnforcedProvider(input.sandboxManager),
    hasGitWorkspace,
    hasManagedPermissionHandler: input.hasManagedPermissionHandler,
    supportsReadOnly,
  };
}
