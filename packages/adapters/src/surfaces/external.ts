// @openscout/adapters — Optional out-of-core external surface plugins (Herdr, Orca, T3).
// Never registered by default on the core structured-protocol spine.
// Fixes from R1 audits:
// - Maps unrecognized states strictly to "unknown" (so ActivityGuard fails closed with `activity_unknown`!)
// - Works seamlessly with pipeline's normalized `input.mode` ("submit" | "draft").

import type {
  ActivityState,
  AdapterCapabilities,
  AdapterHandle,
  AdapterProbeResult,
  AdapterSendInput,
  AdapterSendResult,
  DeliveryAdapter,
  HarnessIdentity,
  RegistryRegistrar,
  RuntimePlugin,
  Session,
  SurfaceTier,
  TurnEventSink,
} from "@openscout/core";

export interface ExternalSurfaceClient {
  findSurface(session: Session, identity: HarnessIdentity): Promise<{
    readonly location: string;
    readonly state: string;
    readonly pid?: number;
  } | null>;
  sendText(location: string, body: string, submit: boolean): Promise<{ readonly ok: boolean; readonly error?: string }>;
}

export function createExternalSurfaceAdapter(opts: {
  readonly id: string;
  readonly harness?: string;
  readonly surfaceTier: SurfaceTier;
  readonly priority?: number;
  readonly client: ExternalSurfaceClient;
}): DeliveryAdapter {
  const capabilities: AdapterCapabilities = {
    canResume: false,
    canSpawn: false,
    canFork: false,
    canSteer: false,
    canQueue: false,
    canDraft: true,
    canAnswer: false,
    canInterrupt: false,
    canClose: false,
  };

  return {
    id: opts.id,
    harness: opts.harness ?? "*",
    surfaceTier: opts.surfaceTier,
    priority: opts.priority ?? 80,
    capabilities,

    async probe(session: Session, identity: HarnessIdentity): Promise<AdapterProbeResult> {
      const found = await opts.client.findSurface(session, identity);
      if (!found) return { state: "cold" };
      return {
        state: "live",
        handle: {
          adapterId: opts.id,
          harness: identity.harness,
          surfaceTier: opts.surfaceTier,
          sessionId: session.id,
          nativeId: session.nativeId,
          location: found.location,
          activity: mapExternalActivity(found.state),
          pid: found.pid,
        },
      };
    },

    async send(handle: AdapterHandle, input: AdapterSendInput, _sink: TurnEventSink): Promise<AdapterSendResult> {
      if (input.constraints.sandbox === "read-only") {
        return {
          accepted: false,
          code: "policy_denied",
          message: `External surface "${opts.id}" cannot enforce sandbox="read-only"; failing closed.`,
          nothingSent: true,
        };
      }
      const submit = input.mode === "submit";
      if (!submit && input.mode !== "draft") {
        return {
          accepted: false,
          code: "mode_unsupported",
          message: `External surface "${opts.id}" supports only "submit" and "draft" modes.`,
          nothingSent: true,
        };
      }
      await input.beforeWrite();
      const res = await opts.client.sendText(handle.location, input.body, submit);
      if (!res.ok) {
        return {
          accepted: false,
          code: "uncertain_delivery",
          message: res.error ?? `External surface "${opts.id}" failed to deliver.`,
          nothingSent: false,
        };
      }
      return {
        accepted: true,
        nativeId: handle.nativeId,
        deliveredOnly: true,
      };
    },
  };
}

export function externalSurfacePlugin(opts: {
  readonly id: string;
  readonly harness?: string;
  readonly surfaceTier: SurfaceTier;
  readonly priority?: number;
  readonly client: ExternalSurfaceClient;
}): RuntimePlugin {
  const adapter = createExternalSurfaceAdapter(opts);
  return {
    id: `openscout.surface.${opts.id}`,
    register(registry: RegistryRegistrar): void {
      registry.registerAdapter(adapter);
    },
  };
}

function mapExternalActivity(state: string): ActivityState {
  const normalized = state.trim().toLowerCase();
  if (normalized === "idle" || normalized === "ready" || normalized === "shell") return "idle";
  if (normalized === "busy" || normalized === "running" || normalized === "streaming") return "busy";
  if (normalized === "waiting" || normalized === "blocked" || normalized === "prompt") return "waiting";
  // NEVER silently map unknown states to "idle" — fail closed!
  return "unknown";
}
