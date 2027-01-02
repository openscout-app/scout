// Seam 2 Bridge: Routes structured-protocol local agent invocations through a shared @openscout/core
// + @openscout/adapters ScoutRuntime behind the exact BrokerLocalInvocationService contract.
// Zero hardcoded harness names (delegates transport->harness mapping to @openscout/adapters).
// Preserves full endpointInvocationPrompt (attachments/context/reply instructions), open-terminal fallback,
// live cancellation via pipeline.control("interrupt"), and strict completion-only returns.

import type { AgentEndpoint, InvocationRequest } from "@openscout/protocol";
import type { DeliveryMode, Flight, RuntimeConfig, SessionPolicy } from "@openscout/core";
import { harnessForLegacyTransport, type ScoutRuntime } from "@openscout/adapters";
import { automaticIntroduction, endpointInvocationPrompt } from "./local-agents.js";
import { assertLocalPlacement } from "./permission-policy.js";

const CANCEL_POLL_SLICE_MS = 1_000;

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
  /** Optional fallback for legacy non-structured transports or live interactive terminal sessions. */
  readonly fallbackInvoke?: (
    endpoint: AgentEndpoint,
    invocation: InvocationRequest,
    hooks?: V2InvocationHooks,
  ) => Promise<V2InvocationResult>;
}

export function isV2StructuredTransport(transport: string | undefined): boolean {
  return Boolean(harnessForLegacyTransport(transport));
}

function readStringMeta(meta: Readonly<Record<string, unknown>> | undefined, ...keys: string[]): string | undefined {
  if (!meta) return undefined;
  for (const key of keys) {
    const val = meta[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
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
  const execEffort = invocation.execution as { reasoningEffort?: string; effort?: string } | undefined;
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

function isTerminal(state: Flight["state"]): boolean {
  return (
    state === "completed"
    || state === "delivered"
    || state === "failed"
    || state === "cancelled"
    || state === "uncertain"
  );
}

/**
 * Seam 2 local invocation executor backed by @openscout/core + @openscout/adapters.
 * Preserves full endpointInvocationPrompt, immediate nativeId observation, live cancel/interrupt,
 * open-terminal fallback, and strict terminal-state honesty.
 */
export async function invokeLocalEndpointViaV2(
  endpoint: AgentEndpoint,
  invocation: InvocationRequest,
  hooks: V2InvocationHooks = {},
  options: V2InvocationBridgeOptions,
): Promise<V2InvocationResult> {
  assertLocalPlacement(invocation.execution?.permissionProfile, endpoint.metadata?.permissionProfile);

  const harness = harnessForLegacyTransport(endpoint.transport);
  if (!harness) {
    if (options.fallbackInvoke) {
      return options.fallbackInvoke(endpoint, invocation, hooks);
    }
    throw new Error(`Unsupported non-structured transport "${String(endpoint.transport ?? "unknown")}"`);
  }

  const definitionId = String(endpoint.metadata?.definitionId ?? endpoint.metadata?.agentName ?? endpoint.agentId);
  // Unlike a named agent lookup, "new" here actually launches a fresh conversation.
  const wantsFresh = invocation.execution?.session === "new";
  const body = endpointInvocationPrompt(endpoint, definitionId, invocation, wantsFresh ? null : undefined).trim();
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
  const mode: DeliveryMode = wantsFresh ? "new" : "submit";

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

  // Subscribe ONLY once targetSessionId/activeFlightId are known (avoids cross-talk on concurrent new spawns).
  let activeFlightId: string | null = null;
  let observedNativeId: string | null = wantsFresh ? null : knownNativeId ?? null;
  let lastProgressAt = 0;

  const unsub = events.subscribe((ev) => {
    if (ev.type === "session.status" && targetSessionId && ev.sessionId === targetSessionId && ev.nativeId && ev.nativeId !== observedNativeId) {
      observedNativeId = ev.nativeId;
      void Promise.resolve(hooks.onSessionObserved?.({ externalSessionId: ev.nativeId })).catch(() => {});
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
      // If session is live in an interactive terminal without a structured channel, delegate to legacy in-place path.
      if (dispatched.error.code === "live_session_not_attachable" && options.fallbackInvoke) {
        return options.fallbackInvoke(endpoint, invocation, hooks);
      }
      throw new Error(`${dispatched.error.code}: ${dispatched.error.message}`);
    }

    targetSessionId = dispatched.session.id;
    activeFlightId = dispatched.flight.id;

    if (dispatched.session.nativeId && dispatched.session.nativeId !== observedNativeId) {
      observedNativeId = dispatched.session.nativeId;
      await hooks.onSessionObserved?.({ externalSessionId: observedNativeId });
    }

    // Wait until terminal state — NEVER return `output: ""` while a turn is still `running` or `waiting`!
    // Poll hooks.shouldContinue() every slice and route cancellation cleanly through pipeline.control("interrupt").
    let finished: Flight | null = store.getFlight(dispatched.flight.id);
    while (finished && !isTerminal(finished.state)) {
      if (hooks.shouldContinue && !hooks.shouldContinue()) {
        const ctrl = await pipeline.control({
          target: { kind: "session", id: targetSessionId },
          action: "interrupt",
          senderId: "broker-cancel",
          reason: "Invocation cancelled by broker.",
        });
        finished = await pipeline.waitForFlight(dispatched.flight.id, 5_000);
        if (!ctrl.ok) {
          throw new Error(
            `cancelled: Invocation ${invocation.id} stop requested, but interrupt control returned ${ctrl.error?.code ?? "error"}: ${ctrl.error?.message ?? "unknown"}`,
          );
        }
        throw new Error(`cancelled: Invocation ${invocation.id} was interrupted via v2 control.`);
      }
      finished = await pipeline.waitForFlight(dispatched.flight.id, CANCEL_POLL_SLICE_MS);
    }

    const finalSession = store.getSession(dispatched.session.id);
    const finalNativeId = finalSession?.nativeId ?? observedNativeId;
    if (finalNativeId && finalNativeId !== observedNativeId) {
      observedNativeId = finalNativeId;
      await hooks.onSessionObserved?.({ externalSessionId: finalNativeId });
    }

    if (!finished) {
      throw new Error(`uncertain_delivery: flight ${dispatched.flight.id} disappeared before completion`);
    }
    if (finished.state === "completed") {
      return {
        output: finished.output ?? "",
        externalSessionId: finalNativeId,
        metadata: {
          v2SessionId: dispatched.session.id,
          v2FlightId: finished.id,
          v2AdapterId: dispatched.adapterId,
          ...automaticIntroduction(endpoint, invocation, endpoint.transport, finalNativeId),
          ...(finalSession?.observedRuntime.model ? { observedModel: finalSession.observedRuntime.model } : {}),
        },
      };
    }
    if (finished.state === "delivered") {
      return {
        output: "",
        externalSessionId: finalNativeId,
        metadata: {
          v2SessionId: dispatched.session.id,
          v2FlightId: finished.id,
          v2AdapterId: dispatched.adapterId,
          deliveredOnly: true,
        },
      };
    }
    if (finished.state === "cancelled") {
      throw new Error(`cancelled: ${finished.errorMessage ?? "Invocation was cancelled."}`);
    }
    throw new Error(
      `${finished.errorCode ?? "turn_failed"}: ${finished.errorMessage ?? `Flight ${finished.id} ended in state ${finished.state}`}`,
    );
  } finally {
    unsub();
  }
}
