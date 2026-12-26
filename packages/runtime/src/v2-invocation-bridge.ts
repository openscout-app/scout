// Seam 2 Bridge: Routes structured-protocol local agent invocations through a shared @openscout/core
// + @openscout/adapters ScoutRuntime behind the exact BrokerLocalInvocationService contract.
// Non-structured legacy transports (e.g. tmux) delegate cleanly to fallbackInvoke during transition.

import type { AgentEndpoint, InvocationRequest } from "@openscout/protocol";
import type { DeliveryMode, RuntimeConfig, SessionPolicy } from "@openscout/core";
import type { ScoutRuntime } from "@openscout/adapters";
import { assertLocalPlacement } from "./permission-policy.js";

const TRANSPORT_TO_HARNESS: Readonly<Record<string, string>> = {
  claude_stream_json: "claude",
  codex_app_server: "codex",
  pi_rpc: "pi",
  antigravity_acp: "antigravity",
  kimi_acp: "kimi",
  grok_acp: "grok",
  opencode_acp: "opencode",
  cursor_acp: "cursor",
  devin_acp: "devin",
};

export interface V2InvocationHooks {
  readonly onSessionObserved?: (metadata: Record<string, unknown>) => Promise<void> | void;
  readonly onProgress?: (summary: string) => Promise<void> | void;
  readonly shouldContinue?: () => boolean;
}

export interface V2InvocationResult {
  readonly output: string;
  readonly externalSessionId?: string | null;
  readonly metadata?: Record<string, unknown>;
}

export interface V2InvocationBridgeOptions {
  readonly runtime: ScoutRuntime;
  /** Optional fallback for legacy non-structured transports (e.g. tmux) or isolated legacy overrides. */
  readonly fallbackInvoke?: (
    endpoint: AgentEndpoint,
    invocation: InvocationRequest,
    hooks?: V2InvocationHooks,
  ) => Promise<V2InvocationResult>;
}

export function isV2StructuredTransport(transport: string | undefined): boolean {
  return typeof transport === "string" && transport in TRANSPORT_TO_HARNESS;
}

function readStringMeta(meta: Readonly<Record<string, unknown>> | undefined, ...keys: string[]): string | undefined {
  if (!meta) return undefined;
  for (const key of keys) {
    const val = meta[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function resolveInvocationBody(invocation: InvocationRequest): string {
  const prompt = typeof invocation.context?.prompt === "string" ? invocation.context.prompt.trim() : "";
  if (prompt) return prompt;
  return (invocation.task ?? "").trim();
}

function resolvePolicy(endpoint: AgentEndpoint, invocation: InvocationRequest): Partial<SessionPolicy> {
  const rawSandbox =
    (invocation.execution as { sandbox?: { profile?: string } } | undefined)?.sandbox?.profile
    ?? readStringMeta(endpoint.metadata as Record<string, unknown> | undefined, "sandbox");
  if (rawSandbox === "read-only" || rawSandbox === "workspace-write" || rawSandbox === "danger-full-access") {
    return { sandbox: rawSandbox };
  }
  return {};
}

function resolveRuntimeConfig(endpoint: AgentEndpoint, invocation: InvocationRequest): Partial<RuntimeConfig> {
  const meta = endpoint.metadata as Record<string, unknown> | undefined;
  const model =
    (typeof invocation.execution?.model === "string" && invocation.execution.model.trim())
    || readStringMeta(meta, "model");
  const systemPrompt = readStringMeta(meta, "systemPrompt");
  const execEffort = (invocation.execution as { reasoningEffort?: string; effort?: string } | undefined);
  const rawEffort =
    (typeof execEffort?.reasoningEffort === "string" && execEffort.reasoningEffort.trim())
    || (typeof execEffort?.effort === "string" && execEffort.effort.trim())
    || readStringMeta(meta, "reasoningEffort", "effort");
  const reasoningEffort =
    rawEffort === "none" || rawEffort === "low" || rawEffort === "medium" || rawEffort === "high" || rawEffort === "max"
      ? rawEffort
      : undefined;
  return {
    ...(model ? { model } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

/**
 * Seam 2 local invocation executor backed by @openscout/core + @openscout/adapters.
 * Preserves exact LocalAgentInvocationResult shape, immediate nativeId observation,
 * progress deltas, and clean fallback for legacy non-structured transports.
 */
export async function invokeLocalEndpointViaV2(
  endpoint: AgentEndpoint,
  invocation: InvocationRequest,
  hooks: V2InvocationHooks = {},
  options: V2InvocationBridgeOptions,
): Promise<V2InvocationResult> {
  assertLocalPlacement(invocation.execution?.permissionProfile, endpoint.metadata?.permissionProfile);

  const harness = endpoint.transport ? TRANSPORT_TO_HARNESS[endpoint.transport] : undefined;
  if (!harness) {
    if (options.fallbackInvoke) {
      return options.fallbackInvoke(endpoint, invocation, hooks);
    }
    throw new Error(`Unsupported non-structured transport "${String(endpoint.transport ?? "unknown")}"`);
  }

  const body = resolveInvocationBody(invocation);
  if (!body) {
    throw new Error(`Invocation ${invocation.id} has an empty prompt body.`);
  }

  const meta = endpoint.metadata as Record<string, unknown> | undefined;
  const knownNativeId = readStringMeta(meta, "externalSessionId", "threadId", "nativeSessionId");
  const projectDir =
    (typeof endpoint.cwd === "string" && endpoint.cwd.trim())
    || (typeof endpoint.projectRoot === "string" && endpoint.projectRoot.trim())
    || process.cwd();

  const { pipeline, store, events } = options.runtime;
  const wantsFresh = invocation.execution?.session === "new";
  const mode: DeliveryMode = wantsFresh ? "new" : "submit";

  // Ensure a canonical v2 session exists (or reuse the physical session matching knownNativeId).
  let targetSessionId: string | null = null;
  if (!wantsFresh && knownNativeId) {
    const existing = store.findSessionByNative(harness, knownNativeId);
    if (existing) {
      targetSessionId = existing.id;
    } else {
      const created = store.upsertSession({
        authorityNode: pipeline.localNodeId,
        harness,
        nativeId: knownNativeId,
        agentId: endpoint.agentId,
        projectDir,
        metadata: { endpointId: endpoint.id, agentName: endpoint.agentId },
      });
      targetSessionId = created.id;
    }
  }

  // Subscribe to live bound/delta events for this flight to feed legacy broker hooks in real time.
  let activeFlightId: string | null = null;
  let observedNativeId: string | null = knownNativeId ?? null;
  let lastProgressAt = 0;

  const unsub = events.subscribe((ev) => {
    if (ev.type === "session.status" && ev.nativeId && ev.nativeId !== observedNativeId) {
      if (!targetSessionId || ev.sessionId === targetSessionId) {
        observedNativeId = ev.nativeId;
        void Promise.resolve(hooks.onSessionObserved?.({ externalSessionId: ev.nativeId })).catch(() => {});
      }
    } else if (ev.type === "turn.delta" && activeFlightId && ev.flightId === activeFlightId && hooks.onProgress) {
      const now = Date.now();
      if (now - lastProgressAt >= 250) {
        lastProgressAt = now;
        void Promise.resolve(hooks.onProgress(ev.text.slice(0, 160))).catch(() => {});
      }
    }
  });

  try {
    const dispatched = await pipeline.dispatch({
      target: targetSessionId
        ? { kind: "session", id: targetSessionId }
        : { kind: "project", dir: projectDir, harness },
      body,
      mode,
      senderId: invocation.requesterId || "broker",
      requestId: invocation.id,
      conversationId: invocation.conversationId,
      harness,
      policy: resolvePolicy(endpoint, invocation),
      runtime: resolveRuntimeConfig(endpoint, invocation),
      metadata: {
        invocationId: invocation.id,
        endpointId: endpoint.id,
        agentId: endpoint.agentId,
      },
    });

    if (!dispatched.ok) {
      throw new Error(`${dispatched.error.code}: ${dispatched.error.message}`);
    }

    targetSessionId = dispatched.session.id;
    activeFlightId = dispatched.flight.id;

    // Emit immediate bound nativeId if open() already observed one before dispatch returned.
    if (dispatched.session.nativeId && dispatched.session.nativeId !== observedNativeId) {
      observedNativeId = dispatched.session.nativeId;
      await hooks.onSessionObserved?.({ externalSessionId: observedNativeId });
    }

    // Wait for terminal completion; respect invocation timeoutMs only as wait window (never kill healthy turns by default).
    const waitMs =
      typeof invocation.timeoutMs === "number" && Number.isFinite(invocation.timeoutMs) && invocation.timeoutMs > 0
        ? Math.max(invocation.timeoutMs, 300_000)
        : 600_000;
    const finished = await pipeline.waitForFlight(dispatched.flight.id, waitMs);
    const finalSession = store.getSession(dispatched.session.id);
    const finalNativeId = finalSession?.nativeId ?? observedNativeId;

    if (finalNativeId && finalNativeId !== observedNativeId) {
      observedNativeId = finalNativeId;
      await hooks.onSessionObserved?.({ externalSessionId: finalNativeId });
    }

    if (!finished) {
      throw new Error(`uncertain_delivery: flight ${dispatched.flight.id} disappeared before completion`);
    }
    if (finished.state === "failed" || finished.state === "uncertain") {
      throw new Error(
        `${finished.errorCode ?? "turn_failed"}: ${finished.errorMessage ?? `Flight ${finished.id} ended in state ${finished.state}`}`,
      );
    }
    if (finished.state === "cancelled") {
      throw new Error(`cancelled: ${finished.errorMessage ?? "Invocation was cancelled."}`);
    }

    return {
      output: finished.output ?? "",
      externalSessionId: finalNativeId,
      metadata: {
        v2SessionId: dispatched.session.id,
        v2FlightId: finished.id,
        v2AdapterId: dispatched.adapterId,
        ...(finalSession?.observedRuntime.model ? { observedModel: finalSession.observedRuntime.model } : {}),
      },
    };
  } finally {
    unsub();
  }
}
