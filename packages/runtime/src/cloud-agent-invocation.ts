/**
 * Cloud agent invocation transport for Scout flights (`on: "cloud"` and
 * `session:managed-agents:<id>` / `session:codex-cloud:<id>`).
 *
 * Bridges Scout's `BrokerLocalInvocationService` flight lifecycle directly to:
 *   - Anthropic Claude Managed Agents (`managed_agents`)
 *   - OpenAI Codex Cloud (`codex_cloud`, CLI 0.180+ `exec --cloud` / `resume --cloud`)
 */

import type { AgentEndpoint, InvocationRequest, ScoutAttribution } from "@openscout/protocol";

import { brokerAttributionFromMetadata } from "./broker-attribution.js";
import { CLOUD_STEER_APPROVAL_REQUIRED_CODE, type CloudSteerApprovalStore } from "./cloud-steer-approvals.js";
import { DeliveryBlockedError } from "./delivery-blocked.js";
import type { CloudAgentProvider } from "./harness-adapter/runtime-descriptors.js";

import {
  countManagedAgentsMirrorLines,
  createManagedAgentsSession,
  findManagedAgentsMirrorFiles,
  readManagedAgentsSessionMeta,
  steerManagedAgentsSession,
  waitForManagedAgentsTurn,
} from "./hub/managed-agents.js";
import {
  findCodexCloudMirrorFiles,
  readCodexCloudSessionMeta,
  startCodexCloudTask,
  steerCodexCloudSession,
} from "./hub/codex-cloud.js";

export type CloudAgentInvocationHooks = {
  onSessionObserved?: (metadata: Record<string, unknown>) => Promise<void> | void;
  onProgress?: (summary: string) => Promise<void> | void;
  shouldContinue?: () => boolean;
};

export type CloudAgentInvocationResult = {
  output: string;
  externalSessionId?: string | null;
  metadata?: Record<string, unknown>;
};

export type CloudAgentInvocationDeps = {
  startCodexCloudTask?: typeof startCodexCloudTask;
  steerCodexCloudSession?: typeof steerCodexCloudSession;
  createManagedAgentsSession?: typeof createManagedAgentsSession;
  steerManagedAgentsSession?: typeof steerManagedAgentsSession;
  waitForManagedAgentsTurn?: typeof waitForManagedAgentsTurn;
  countManagedAgentsMirrorLines?: typeof countManagedAgentsMirrorLines;
  findManagedAgentsMirrorFiles?: typeof findManagedAgentsMirrorFiles;
  readManagedAgentsSessionMeta?: typeof readManagedAgentsSessionMeta;
  findCodexCloudMirrorFiles?: typeof findCodexCloudMirrorFiles;
  readCodexCloudSessionMeta?: typeof readCodexCloudSessionMeta;
  /** The runtime's operator approvals. Without them, only the operator steers an external session. */
  steerApprovals?: Pick<CloudSteerApprovalStore, "consume">;
};

function metadataString(record: Record<string, unknown> | undefined, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function resolveExistingCloudSessionId(endpoint: AgentEndpoint): string | null {
  const fromMeta = metadataString(endpoint.metadata, "externalSessionId")
    ?? metadataString(endpoint.metadata, "nativeSessionId");
  if (fromMeta) return fromMeta;
  const raw = endpoint.sessionId?.trim();
  if (!raw) return null;
  // Local placeholder session IDs created before provider spawn start with `session-`.
  if (raw.startsWith("session-") || raw.startsWith("cloud-")) return null;
  return raw;
}

function resolveCloudOrigin(
  provider: CloudAgentProvider,
  endpoint: AgentEndpoint,
  existingSessionId: string | null,
  deps: CloudAgentInvocationDeps,
): "scout" | "external" {
  const metaOrigin = endpoint.metadata?.origin;
  if (metaOrigin === "scout" || metaOrigin === "external") return metaOrigin;
  if (!existingSessionId) return "scout";
  if (provider === "managed-agents") {
    const mirror = (deps.findManagedAgentsMirrorFiles ?? findManagedAgentsMirrorFiles)(existingSessionId);
    const meta = mirror ? (deps.readManagedAgentsSessionMeta ?? readManagedAgentsSessionMeta)(mirror.metaPath) : null;
    if (meta?.origin === "scout" || meta?.origin === "external") return meta.origin;
  } else {
    const mirror = (deps.findCodexCloudMirrorFiles ?? findCodexCloudMirrorFiles)(existingSessionId);
    const meta = mirror ? (deps.readCodexCloudSessionMeta ?? readCodexCloudSessionMeta)(mirror.metaPath) : null;
    if (meta?.origin === "scout" || meta?.origin === "external") return meta.origin;
  }
  return endpoint.metadata?.observedExternal === true ? "external" : "scout";
}

function cloudProviderForEndpoint(endpoint: AgentEndpoint): CloudAgentProvider {
  const transport = endpoint.transport as string;
  const harness = endpoint.harness as string;
  const metaProvider = metadataString(endpoint.metadata, "cloudProvider");
  if (transport === "codex_cloud" || harness === "codex-cloud" || metaProvider === "codex-cloud") {
    return "codex-cloud";
  }
  return "managed-agents";
}

/**
 * Why this turn may not reach a cloud session, or null when it may. Every path
 * that sends a prompt to an existing cloud session asks here first. A session
 * started outside Scout (a CI job, a personal ChatGPT or iOS session) takes a
 * turn from the local operator, or one the operator approved; asking uses the
 * approval up.
 */
export function externalCloudSteerRefusal(input: {
  endpoint: AgentEndpoint;
  sessionId: string;
  prompt: string;
  requesterId: string | undefined;
  /** Runtime-stamped attribution, never a caller's claim. */
  attribution: ScoutAttribution | undefined;
}, deps: CloudAgentInvocationDeps = {}): string | null {
  const { endpoint, sessionId, prompt, requesterId, attribution } = input;
  const provider = cloudProviderForEndpoint(endpoint);
  if (resolveCloudOrigin(provider, endpoint, sessionId, deps) !== "external") return null;
  if (attribution?.source === "local-admin") return null;
  if (requesterId && deps.steerApprovals?.consume({ requesterId, sessionId, prompt })) return null;
  return `Refused: cloud session ${sessionId} (${provider}) was started outside Scout. `
    + "Operator approval is required before an agent steers an external cloud session "
    + `(${CLOUD_STEER_APPROVAL_REQUIRED_CODE}).`;
}

export async function invokeCloudAgentEndpoint(
  endpoint: AgentEndpoint,
  invocation: InvocationRequest,
  hooks: CloudAgentInvocationHooks = {},
  deps: CloudAgentInvocationDeps = {},
): Promise<CloudAgentInvocationResult> {
  const prompt = invocation.task.trim();
  if (!prompt) {
    throw new Error("A non-empty prompt is required to invoke a cloud agent.");
  }

  const provider = cloudProviderForEndpoint(endpoint);
  const existingSessionId = resolveExistingCloudSessionId(endpoint);
  const origin = resolveCloudOrigin(provider, endpoint, existingSessionId, deps);
  const refusal = existingSessionId
    ? externalCloudSteerRefusal({
        endpoint,
        sessionId: existingSessionId,
        prompt,
        requesterId: invocation.requesterId,
        attribution: brokerAttributionFromMetadata(invocation.metadata),
      }, deps)
    : null;
  if (refusal) {
    // Nothing was sent and the session is fine, so it stays routable for the approved retry.
    throw new DeliveryBlockedError({
      stage: CLOUD_STEER_APPROVAL_REQUIRED_CODE,
      summary: "This session was started outside Scout. The operator must approve this message first.",
      message: refusal,
    });
  }

  const controller = new AbortController();
  const stopWatcher = hooks.shouldContinue
    ? setInterval(() => {
        if (!hooks.shouldContinue?.() && !controller.signal.aborted) {
          controller.abort();
        }
      }, 1_000)
    : null;
  stopWatcher?.unref?.();

  const requestedModel = invocation.execution?.model?.trim()
    || metadataString(endpoint.metadata, "model")
    || undefined;
  const requestedEffort = invocation.execution?.reasoningEffort?.trim() || undefined;
  const envId = metadataString(endpoint.metadata, "envId")
    || (typeof invocation.context?.envId === "string" && invocation.context.envId.trim() ? invocation.context.envId.trim() : undefined);
  const branch = metadataString(endpoint.metadata, "branch")
    || (typeof invocation.context?.branch === "string" && invocation.context.branch.trim() ? invocation.context.branch.trim() : undefined);

  try {
    if (provider === "codex-cloud") {
      if (existingSessionId) {
        await hooks.onProgress?.(`Sending follow-up turn to Codex Cloud (${existingSessionId})…`);
        const steered = await (deps.steerCodexCloudSession ?? steerCodexCloudSession)(existingSessionId, prompt, {
          signal: controller.signal,
        });
        if (!steered.ok) {
          throw new Error(steered.error);
        }
        return {
          output: steered.reply?.trim() || "Codex Cloud follow-up turn completed.",
          externalSessionId: steered.sessionId,
          metadata: {
            cloud: true,
            cloudProvider: "codex-cloud",
            origin,
            externalSessionId: steered.sessionId,
            nativeSessionId: steered.sessionId,
            ...(requestedModel ? { model: requestedModel } : {}),
          },
        };
      }

      await hooks.onProgress?.("Starting Codex Cloud thread…");
      const started = await (deps.startCodexCloudTask ?? startCodexCloudTask)({
        prompt,
        envId,
        model: requestedModel,
        effort: requestedEffort,
        branch,
        signal: controller.signal,
        onSessionStarted: async (threadId) => {
          await hooks.onSessionObserved?.({
            cloud: true,
            cloudProvider: "codex-cloud",
            origin: "scout",
            externalSessionId: threadId,
            nativeSessionId: threadId,
            ...(requestedModel ? { model: requestedModel } : {}),
          });
          await hooks.onProgress?.(`Codex Cloud thread ${threadId} running…`);
        },
      });
      if (!started.ok) {
        throw new Error(started.error);
      }
      return {
        output: started.reply?.trim() || `Codex Cloud session ${started.taskId} completed.`,
        externalSessionId: started.taskId,
        metadata: {
          cloud: true,
          cloudProvider: "codex-cloud",
          origin: "scout",
          externalSessionId: started.taskId,
          nativeSessionId: started.taskId,
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(started.envId ? { envId: started.envId } : {}),
        },
      };
    }

    // Anthropic Claude Managed Agents (`managed-agents`)
    if (existingSessionId) {
      const priorLines = (deps.countManagedAgentsMirrorLines ?? countManagedAgentsMirrorLines)(existingSessionId);
      await hooks.onProgress?.(`Steering Claude Managed Agents session ${existingSessionId}…`);
      const sent = await (deps.steerManagedAgentsSession ?? steerManagedAgentsSession)(existingSessionId, prompt);
      if (!sent.ok) {
        throw new Error(sent.detail);
      }
      const settled = await (deps.waitForManagedAgentsTurn ?? waitForManagedAgentsTurn)(existingSessionId, {
        afterLineCount: priorLines,
        signal: controller.signal,
        onProgress: (status) => hooks.onProgress?.(`Claude Managed Agents (${status})…`),
      });
      if (!settled.ok) {
        throw new Error(settled.error);
      }
      return {
        output: settled.reply,
        externalSessionId: settled.sessionId,
        metadata: {
          cloud: true,
          cloudProvider: "managed-agents",
          origin,
          externalSessionId: settled.sessionId,
          nativeSessionId: settled.sessionId,
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(settled.requiresAction ? { requiresAction: true } : {}),
        },
      };
    }

    await hooks.onProgress?.("Creating Claude Managed Agents session…");
    const created = await (deps.createManagedAgentsSession ?? createManagedAgentsSession)({
      prompt,
      model: requestedModel,
      source: "scout-broker",
      signal: controller.signal,
    });
    if (!created.ok) {
      throw new Error(created.error);
    }
    await hooks.onSessionObserved?.({
      cloud: true,
      cloudProvider: "managed-agents",
      origin: "scout",
      externalSessionId: created.sessionId,
      nativeSessionId: created.sessionId,
      model: created.model,
    });
    await hooks.onProgress?.(`Claude Managed Agents session ${created.sessionId} running…`);
    const settled = await (deps.waitForManagedAgentsTurn ?? waitForManagedAgentsTurn)(created.sessionId, {
      afterLineCount: 0,
      signal: controller.signal,
      onProgress: (status) => hooks.onProgress?.(`Claude Managed Agents (${status})…`),
    });
    if (!settled.ok) {
      throw new Error(settled.error);
    }
    return {
      output: settled.reply,
      externalSessionId: created.sessionId,
      metadata: {
        cloud: true,
        cloudProvider: "managed-agents",
        origin: "scout",
        externalSessionId: created.sessionId,
        nativeSessionId: created.sessionId,
        model: created.model,
        ...(settled.requiresAction ? { requiresAction: true } : {}),
      },
    };
  } finally {
    if (stopWatcher) clearInterval(stopWatcher);
  }
}
