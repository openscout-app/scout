// Seam 1 Bridge: Routes live exact-session input through @openscout/core + @openscout/adapters
// behind the exact legacy InPlaceDelivery contract used by broker-session-input-delivery.ts.
// Structured protocols (e.g., claude-channel) and fail-closed ownership/gate checks run FIRST;
// optional legacy fallback is consulted only when no structured channel answers and ownership is clear.

import {
  Registry,
  RoutingPipeline,
  ScoutStore,
  type HarnessProvider,
  type RuntimePlugin,
} from "@openscout/core";
import {
  AntigravityProvider,
  ClaudeChannelAdapter,
  ClaudeProvider,
  CodexProvider,
  HarnessDiskResolver,
  legacyViaForAdapter,
  legacyViaForHarness,
  type ClaudeChannelAdapterOptions,
  type ClaudeProviderOptions,
  type CodexProviderOptions,
} from "@openscout/adapters";
import type { ScoutSessionInputReceipt } from "@openscout/protocol";
import type { InPlaceDelivery } from "./in-place/deliver.js";

export interface V2SessionInputBridgeOptions {
  readonly nodeId?: string;
  /** Optional shared v2 RoutingPipeline (e.g. owned by broker-daemon so live PID ownership is unified across Seam 1 & Seam 2). */
  readonly pipeline?: RoutingPipeline;
  readonly claude?: ClaudeProviderOptions;
  readonly claudeChannel?: ClaudeChannelAdapterOptions;
  readonly codex?: CodexProviderOptions;
  readonly antigravityWaitingDir?: string;
  readonly extraPlugins?: readonly RuntimePlugin[];
  /** Optional transition fallback for non-protocol surfaces (Herdr/Orca/Desktop) when no structured channel exists. */
  readonly fallbackSubmit?: (input: {
    sessionId: string;
    harness: ScoutSessionInputReceipt["harness"];
    body: string;
  }) => Promise<InPlaceDelivery>;
}

function createLiveProbePipeline(options: V2SessionInputBridgeOptions): { pipeline: RoutingPipeline; close: () => void } {
  const store = new ScoutStore();
  const registry = new Registry();
  registry.registerResolver(new HarnessDiskResolver(registry));

  const claudeProvider = new ClaudeProvider(options.claude);
  const claudeChannel = new ClaudeChannelAdapter(options.claudeChannel);
  const codexProvider = new CodexProvider(options.codex);
  const antigravityProvider: HarnessProvider = new AntigravityProvider(options.antigravityWaitingDir);

  registry.registerProvider(claudeProvider);
  registry.registerAdapter(claudeChannel);
  registry.registerProvider(codexProvider);
  registry.registerProvider(antigravityProvider);

  for (const plugin of options.extraPlugins ?? []) {
    registry.use(plugin);
  }

  const pipeline = new RoutingPipeline({
    store,
    registry,
    localNodeId: options.nodeId ?? "local",
  });

  return {
    pipeline,
    close: () => store.close(),
  };
}

/**
 * Seam 1 live session input delivery powered by @openscout/core + @openscout/adapters.
 * Preserves 100% of the InPlaceDelivery contract while enforcing v2 fail-closed ownership & gate checks.
 */
export async function deliverSessionInputViaV2(
  input: { sessionId: string; harness: ScoutSessionInputReceipt["harness"]; body: string },
  options: V2SessionInputBridgeOptions = {},
): Promise<InPlaceDelivery> {
  const via = legacyViaForHarness(input.harness);
  const owned = options.pipeline ? null : createLiveProbePipeline(options);
  const pipeline = options.pipeline ?? owned!.pipeline;
  const close = () => owned?.close();

  try {
    const inspected = await pipeline.inspect({
      kind: "native",
      id: input.sessionId,
      harness: input.harness,
    });

    if (!inspected.ok) {
      const code = inspected.error?.code;
      const msg = inspected.error?.message ?? "Live session check failed.";
      if (code === "session_waiting") {
        return {
          ok: false,
          code: "session_blocked",
          via,
          location: String(inspected.error?.details?.location ?? `${input.harness}:${input.sessionId.slice(0, 8)}`),
        };
      }
      if (code === "surface_unavailable") {
        return {
          ok: false,
          code: "in_place_failed",
          via,
          location: `${input.harness}:${input.sessionId.slice(0, 8)}`,
          detail: msg,
          nothingSent: true,
        };
      }
      if (code === "ambiguous_session" || code === "ambiguous_harness") {
        return { ok: false, code: "session_ambiguous" };
      }
      // Session not discovered on disk / no live v2 record -> consult transition fallback or return not_live.
      if (options.fallbackSubmit) {
        return await options.fallbackSubmit(input);
      }
      return { ok: false, code: "not_live" };
    }

    // Multiple live surfaces detected (e.g., 2 live Claude PIDs on one native session) -> fail closed immediately!
    const conflict = inspected.probes.find((p) => p.state === "conflict");
    if (conflict) {
      return { ok: false, code: "session_ambiguous" };
    }

    // A live attachable structured channel probe errored or detected a hostPid mismatch -> fail closed, NEVER fall back!
    // Ignore `unavailable` from cold-spawn protocol adapters (`canSpawn !== false`, e.g. CLI binary missing on PATH)
    // because Seam 1 targets an already-live session and may fall through to the live terminal surface.
    const unavailable = inspected.probes.find((p) => p.state === "unavailable" && p.canSpawn === false);
    if (unavailable) {
      return {
        ok: false,
        code: "in_place_failed",
        via,
        location: `${input.harness}:${input.sessionId.slice(0, 8)}`,
        detail: unavailable.reason ?? "Structured channel probe failed.",
        nothingSent: true,
      };
    }

    // Live structured handle verified (e.g. claude-channel) -> deliver through v2 pipeline!
    const liveProbe = inspected.probes.find((p) => p.state === "live" && p.handle);
    if (liveProbe?.handle) {
      const dispatched = await pipeline.dispatch({
        target: { kind: "native", id: input.sessionId, harness: input.harness },
        body: input.body,
        mode: "submit",
        senderId: "broker-session-input",
        surface: { adapterId: liveProbe.adapterId, location: liveProbe.handle.location },
      });

      if (dispatched.ok) {
        return {
          ok: true,
          via: legacyViaForAdapter(liveProbe.adapterId, input.harness),
          location: liveProbe.handle.location,
        };
      }

      const err = dispatched.error;
      if (err.code === "session_busy") {
        return { ok: false, code: "busy", via, location: liveProbe.handle.location, detail: err.message };
      }
      if (err.code === "activity_unknown") {
        return { ok: false, code: "activity_unknown", via, location: liveProbe.handle.location, detail: err.message };
      }
      if (err.code === "session_waiting") {
        return { ok: false, code: "session_blocked", via, location: liveProbe.handle.location };
      }
      return {
        ok: false,
        code: "in_place_failed",
        via,
        location: liveProbe.handle.location,
        detail: err.message,
        ...(err.nothingSent ? { nothingSent: true as const } : {}),
      };
    }

    // No structured live handle answered.
    // If an external live process holds the session (or during transition for Herdr/Orca), delegate to optional fallback;
    // otherwise fail closed if external live PIDs exist, or report not_live when genuinely cold.
    if (options.fallbackSubmit) {
      return await options.fallbackSubmit(input);
    }

    const externalPids = inspected.identity?.externalLivePids ?? [];
    if (externalPids.length > 0) {
      return {
        ok: false,
        code: "in_place_failed",
        via,
        location: `pid:${externalPids.join(",")}`,
        detail: `Session is live in external process(es) ${externalPids.join(", ")} with no structured control channel.`,
        nothingSent: true,
      };
    }

    return { ok: false, code: "not_live" };
  } finally {
    close();
  }
}
