// @openscout/core — The 4-stage async routing pipeline.
// 1. Find / identify session
// 2. Identify harness
// 3. Apply adapter (probe -> select -> guard -> reserve -> accept-then-stream)
// 4. Handle errors (honest, never silent, never double-send)
//
// Zero hardcoded harness names, transport names, or surface names.

import { createHash, randomUUID } from "node:crypto";
import { makeError, toDispatchFailure } from "./errors.js";
import { EventBus } from "./events.js";
import { ActivityGuard, mergeTightenOnlyPolicy, SandboxPolicyGuard } from "./guards.js";
import { Registry } from "./registry.js";
import { extractTargetHost, isLocalHost, StoreSessionResolver } from "./resolvers.js";
import type { ScoutStore } from "./store.js";
import type {
  AdapterHandle,
  AdapterProbeResult,
  ControlRequest,
  ControlResult,
  DeliveryAdapter,
  DeliveryMode,
  DeliveryRequest,
  DispatchResult,
  DispatchTrace,
  Flight,
  FyiRequest,
  FyiResult,
  HarnessIdentity,
  InspectResult,
  LaunchConstraints,
  NormalizedDeliveryRequest,
  RemoteForwarder,
  ResolvedSession,
  RuntimeConfig,
  Session,
  SessionPolicy,
  SessionResolverContext,
  SessionTarget,
  SurfaceChoice,
  TraceStep,
  TurnEvent,
} from "./types.js";

const MIN_WATCHDOG_TIMEOUT_MS = 50;

export interface RoutingPipelineOptions {
  readonly store: ScoutStore;
  readonly registry: Registry;
  readonly events?: EventBus;
  readonly localNodeId: string;
  readonly localAliases?: readonly string[];
  readonly defaultHarness?: string | null;
  readonly forwarder?: RemoteForwarder;
  readonly ownerEpoch?: string;
}

interface ActiveRun {
  readonly flightId: string;
  readonly sessionId: string;
  readonly adapter: DeliveryAdapter;
  readonly handle: AdapterHandle;
  readonly nativeTurnId?: string | null;
  readonly watchdog?: ReturnType<typeof setTimeout>;
}

interface InflightDispatch {
  readonly requestHash: string;
  readonly promise: Promise<DispatchResult>;
}

export class RoutingPipeline {
  readonly store: ScoutStore;
  readonly registry: Registry;
  readonly events: EventBus;
  readonly localNodeId: string;
  readonly localAliases: readonly string[];
  readonly defaultHarness: string | null;
  readonly ownerEpoch: string;
  private readonly forwarder?: RemoteForwarder;

  /** Coalesces concurrent requests sharing (senderId, requestId) with hash check so only one enters reserve/send. */
  private readonly inflightByKey = new Map<string, InflightDispatch>();
  /** Serializes open/send operations per session so two requests never spawn competing writers. */
  private readonly sessionQueues = new Map<string, Promise<void>>();
  /** Live adapter handles for active flights (enables answer / interrupt / close / watchdog). */
  private readonly activeRunsByFlight = new Map<string, ActiveRun>();
  private readonly activeRunsBySession = new Map<string, ActiveRun>();
  /** Maps forwarded remote flight IDs to their authoritative peer nodeId for origin-side waitForFlight. */
  private readonly remoteFlightPeers = new Map<string, string>();
  /** Waiters for terminal flight transitions (used by waitForFlight). */
  private readonly flightWaiters = new Map<string, Set<(flight: Flight) => void>>();

  constructor(options: RoutingPipelineOptions) {
    this.store = options.store;
    this.registry = options.registry;
    this.events = options.events ?? new EventBus();
    this.localNodeId = options.localNodeId;
    this.localAliases = options.localAliases ?? [];
    this.defaultHarness = options.defaultHarness ?? null;
    this.forwarder = options.forwarder;
    this.ownerEpoch = options.ownerEpoch ?? `run_${randomUUID().slice(0, 12)}`;

    // Register default core resolver and guards if not already registered.
    if (!this.registry.getResolvers().some((r) => r.id === "core.store")) {
      this.registry.registerResolver(new StoreSessionResolver(this.store));
    }
    if (!this.registry.getGuards().some((g) => g.id === "core.sandbox-policy")) {
      this.registry.registerGuard(new SandboxPolicyGuard());
    }
    if (!this.registry.getGuards().some((g) => g.id === "core.activity-guard")) {
      this.registry.registerGuard(new ActivityGuard());
    }
  }

  private resolverCtx(readOnly: boolean): SessionResolverContext {
    return {
      localNodeId: this.localNodeId,
      localAliases: this.localAliases,
      readOnly,
      defaultHarness: this.defaultHarness,
    };
  }

  // -------------------------------------------------------------------------
  // Public API: dispatch (async accept-then-stream)
  // -------------------------------------------------------------------------

  async dispatch(rawReq: DeliveryRequest): Promise<DispatchResult> {
    const trace = createTrace();
    const normRes = normalizeRequest(rawReq);
    if (!normRes.ok) {
      return this.failResult(trace, normRes.error, rawReq.requestId ?? null);
    }
    const req = normRes.request;

    if (req.requestId) {
      const key = `${req.senderId}::${req.requestId}`;
      const inflight = this.inflightByKey.get(key);
      if (inflight) {
        if (inflight.requestHash !== req.requestHash) {
          return this.failResult(
            trace,
            makeError("invalid_request", {
              message: `requestId "${req.requestId}" is already in-flight with a different payload.`,
            }),
            req.requestId,
          );
        }
        return inflight.promise;
      }
      const promise = this.dispatchNormalized(req, trace).finally(() => {
        this.inflightByKey.delete(key);
      });
      this.inflightByKey.set(key, { requestHash: req.requestHash, promise });
      return promise;
    }

    return this.dispatchNormalized(req, trace);
  }

  /** Wait until a flight reaches a terminal state (or timeout elapses), including forwarded remote flights. */
  async waitForFlight(flightId: string, timeoutMs = 30_000): Promise<Flight | null> {
    const remotePeerId = this.remoteFlightPeers.get(flightId);
    if (remotePeerId && this.forwarder?.forwardWait) {
      const peer = this.store.getPeer(remotePeerId);
      if (peer) {
        const remoteFlight = await this.forwarder.forwardWait(peer, flightId, timeoutMs);
        if (remoteFlight && isTerminalFlightState(remoteFlight.state)) {
          this.remoteFlightPeers.delete(flightId);
        }
        return remoteFlight;
      }
    }

    const existing = this.store.getFlight(flightId);
    if (!existing) return null;
    if (isTerminalFlightState(existing.state)) return existing;

    return new Promise<Flight | null>((resolve) => {
      let settled = false;
      const done = (flight: Flight | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.flightWaiters.get(flightId);
        if (set) {
          set.delete(onTerminal);
          if (set.size === 0) this.flightWaiters.delete(flightId);
        }
        resolve(flight);
      };

      const onTerminal = (flight: Flight) => done(flight);
      let set = this.flightWaiters.get(flightId);
      if (!set) {
        set = new Set();
        this.flightWaiters.set(flightId, set);
      }
      set.add(onTerminal);

      // Re-check after registering to avoid race with concurrent completion.
      const recheck = this.store.getFlight(flightId);
      if (recheck && isTerminalFlightState(recheck.state)) {
        done(recheck);
        return;
      }

      const timer = setTimeout(() => {
        done(this.store.getFlight(flightId));
      }, Math.max(50, timeoutMs));
    });
  }

  /** Send an FYI / notification message without launching a harness flight. */
  sendFyi(req: FyiRequest): FyiResult {
    const { message, deliveries } = this.store.createFyi({
      conversationId: req.conversationId,
      sessionId: req.sessionId ?? null,
      senderId: req.senderId,
      recipients: req.recipients,
      body: req.body,
      requestId: req.requestId ?? null,
      metadata: req.metadata,
    });
    return { ok: true, message, deliveries };
  }

  // -------------------------------------------------------------------------
  // Public API: inspect (strictly read-only — never mutates SQLite)
  // -------------------------------------------------------------------------

  async inspect(target: SessionTarget): Promise<InspectResult> {
    const trace = createTrace();
    const resolvedOut = await this.stageResolve(target, true, trace);
    if (!resolvedOut.ok) {
      return { ok: false, probes: [], openGates: [], error: resolvedOut.error, trace };
    }

    const resolved = resolvedOut.resolved;
    if (resolved.isRemote) {
      const peer = this.store.getPeer(resolved.session.authorityNode);
      if (!peer || !this.forwarder) {
        return {
          ok: false,
          session: resolved.session,
          probes: [],
          openGates: [],
          error: makeError("remote_unavailable", {
            message: `Peer "${resolved.session.authorityNode}" is unavailable for remote inspect.`,
          }),
          trace,
        };
      }
      return this.forwarder.forwardInspect(peer, target);
    }

    const idOut = await this.stageIdentify(resolved, undefined, trace);
    if (!idOut.ok) {
      return {
        ok: false,
        session: resolved.session,
        probes: [],
        openGates: resolved.session.id ? this.store.listOpenGates(resolved.session.id) : [],
        error: idOut.error,
        trace,
      };
    }

    const adapters = this.registry.getAdaptersForHarness(idOut.identity.harness);
    const probes: InspectResult["probes"][number][] = [];
    for (const adapter of adapters) {
      const probe = await safeProbe(adapter, resolved.session, idOut.identity);
      probes.push({
        adapterId: adapter.id,
        surfaceTier: adapter.surfaceTier,
        canSpawn: adapter.capabilities.canSpawn,
        state: probe.state,
        handle: probe.state === "live" ? probe.handle : undefined,
        reason: probe.state === "unavailable" || probe.state === "conflict" ? probe.reason : undefined,
        surfaces: probe.state === "conflict" ? probe.surfaces : undefined,
      });
    }

    const openGates = resolved.session.id ? this.store.listOpenGates(resolved.session.id) : [];
    const activeFlight = resolved.session.id ? (this.store.getActiveFlightForSession(resolved.session.id) ?? undefined) : undefined;

    return {
      ok: true,
      session: resolved.session,
      identity: idOut.identity,
      probes,
      openGates,
      activeFlight,
      trace,
    };
  }

  // -------------------------------------------------------------------------
  // Public API: control (interrupt / close / answer gate)
  // -------------------------------------------------------------------------

  async control(req: ControlRequest): Promise<ControlResult> {
    const trace = createTrace();

    // Gate answer can be routed directly by gateId even if caller only passes a minimal target.
    if (req.action === "answer") {
      if (!req.gateId || !req.answer) {
        return {
          ok: false,
          error: makeError("invalid_request", { message: "control(action=\"answer\") requires gateId and answer." }),
          trace,
        };
      }
      const gate = this.store.getGate(req.gateId);
      if (!gate) {
        return { ok: false, error: makeError("gate_not_found"), trace };
      }
      if (gate.state !== "open") {
        return { ok: false, error: makeError("gate_already_resolved"), gate, trace };
      }
      const session = this.store.getSession(gate.sessionId);
      if (session && !isLocalHost(session.authorityNode, this.resolverCtx(true))) {
        const peer = this.store.getPeer(session.authorityNode);
        if (!peer || !this.forwarder) {
          return { ok: false, error: makeError("remote_unavailable"), trace };
        }
        return this.forwarder.forwardControl(peer, req);
      }

      const run = this.activeRunsByFlight.get(gate.flightId) ?? this.activeRunsBySession.get(gate.sessionId);
      if (!run || !run.adapter.answer) {
        return {
          ok: false,
          session: session ?? undefined,
          gate,
          error: makeError("surface_unavailable", {
            message: "No live adapter handle is attached to answer this gate.",
          }),
          trace,
        };
      }

      // Atomically claim & resolve the open gate BEFORE dispatching answer to the adapter:
      // 1) prevents two concurrent operator clicks from double-answering the same gate;
      // 2) prevents a fast-completing turn from expiring the gate before resolveGate runs.
      const resolvedGate = this.store.resolveGate(gate.id, req.answer, req.senderId);
      if (!resolvedGate) {
        return { ok: false, session: session ?? undefined, error: makeError("gate_already_resolved"), trace };
      }

      try {
        await run.adapter.answer(run.handle, gate.id, req.answer);
      } catch (err) {
        // Roll back gate to open so the operator is not locked out after a transient adapter error.
        this.store.reopenGate(gate.id);
        return { ok: false, session: session ?? undefined, gate: this.store.getGate(gate.id) ?? gate, error: toDispatchFailure(err), trace };
      }

      // Only transition back to `running` once ALL open gates on this session are answered.
      if (this.store.listOpenGates(gate.sessionId).length === 0) {
        this.store.transitionFlight(gate.flightId, "running");
        this.events.emit({
          type: "flight.state",
          flightId: gate.flightId,
          sessionId: gate.sessionId,
          state: "running",
          adapterId: run.adapter.id,
        });
      }
      this.events.emit({
        type: "gate.resolved",
        gateId: resolvedGate.id,
        flightId: resolvedGate.flightId,
        sessionId: resolvedGate.sessionId,
        answer: resolvedGate.answer,
      });
      return { ok: true, session: session ?? undefined, gate: resolvedGate, trace };
    }

    const resolvedOut = await this.stageResolve(req.target, true, trace);
    if (!resolvedOut.ok) {
      return { ok: false, error: resolvedOut.error, trace };
    }
    const resolved = resolvedOut.resolved;

    if (resolved.isRemote) {
      const peer = this.store.getPeer(resolved.session.authorityNode);
      if (!peer || !this.forwarder) {
        return { ok: false, error: makeError("remote_unavailable"), trace };
      }
      return this.forwarder.forwardControl(peer, req);
    }

    const run = this.activeRunsBySession.get(resolved.session.id);
    if (req.action === "interrupt") {
      if (run?.adapter.interrupt) {
        try {
          await run.adapter.interrupt(run.handle, run.nativeTurnId);
          return { ok: true, session: resolved.session, trace };
        } catch (err) {
          return { ok: false, session: resolved.session, error: toDispatchFailure(err), trace };
        }
      }
      // Fallback: probe live adapter for interrupt capability.
      const idOut = await this.stageIdentify(resolved, undefined, trace);
      if (idOut.ok) {
        for (const adapter of this.registry.getAdaptersForHarness(idOut.identity.harness)) {
          if (!adapter.interrupt) continue;
          const probe = await safeProbe(adapter, resolved.session, idOut.identity);
          if (probe.state === "live") {
            try {
              await adapter.interrupt(probe.handle);
              return { ok: true, session: resolved.session, trace };
            } catch (err) {
              return { ok: false, session: resolved.session, error: toDispatchFailure(err), trace };
            }
          }
        }
      }
      return {
        ok: false,
        session: resolved.session,
        error: makeError("surface_unavailable", { message: "No live interruptible surface found for this session." }),
        trace,
      };
    }

    if (req.action === "close") {
      if (run) {
        if (run.watchdog) clearTimeout(run.watchdog);
        if (run.adapter.close) {
          try {
            await run.adapter.close(run.handle);
          } catch (err) {
            return { ok: false, session: resolved.session, error: toDispatchFailure(err), trace };
          }
        }
        this.activeRunsBySession.delete(resolved.session.id);
        this.activeRunsByFlight.delete(run.flightId);
        // Ensure any in-flight turn is finalized as cancelled rather than staying stuck `running`.
        const activeF = this.store.getFlight(run.flightId);
        if (activeF && !isTerminalFlightState(activeF.state)) {
          const finalized = this.store.finalizeFlight(run.flightId, "cancelled", {
            errorCode: "cancelled",
            errorMessage: req.reason ?? "Session closed by operator.",
            sessionStatus: "closed",
          });
          if (finalized) {
            this.notifyFlightWaiters(finalized.flight);
          }
        }
      } else {
        const idOut = await this.stageIdentify(resolved, undefined, trace);
        if (idOut.ok) {
          for (const adapter of this.registry.getAdaptersForHarness(idOut.identity.harness)) {
            if (!adapter.close) continue;
            const probe = await safeProbe(adapter, resolved.session, idOut.identity);
            if (probe.state === "live") {
              await adapter.close(probe.handle);
            }
          }
        }
      }
      if (resolved.session.id) {
        this.store.updateSessionStatus(resolved.session.id, "closed");
      }
      return { ok: true, session: this.store.getSession(resolved.session.id) ?? resolved.session, trace };
    }

    return { ok: false, error: makeError("invalid_request", { message: `Unknown control action "${String(req.action)}"` }), trace };
  }

  // -------------------------------------------------------------------------
  // Core 4-stage dispatch flow
  // -------------------------------------------------------------------------

  private async dispatchNormalized(req: NormalizedDeliveryRequest, trace: DispatchTrace): Promise<DispatchResult> {
    // Fast-path idempotency check BEFORE touching resolvers/adapters if (senderId, requestId) already exists.
    if (req.requestId) {
      const existingFlight = this.store.findFlightByRequestId(req.senderId, req.requestId);
      if (existingFlight) {
        if (existingFlight.requestHash && existingFlight.requestHash !== req.requestHash) {
          return this.failResult(
            trace,
            makeError("invalid_request", {
              message: `requestId "${req.requestId}" was already used with a different payload.`,
            }),
            req.requestId,
          );
        }
        // Only replay if NOT a retryable pre-wire failure (`dispatchedAt === null`).
        if (!(existingFlight.state === "failed" && existingFlight.dispatchedAt === null)) {
          return this.replayExistingFlight(existingFlight, trace);
        }
      }
    }

    // Stage 1: Find / identify session (read-only resolution first).
    const resolvedOut = await this.stageResolve(req.target, false, trace);
    if (!resolvedOut.ok) {
      return this.failResult(trace, resolvedOut.error, req.requestId);
    }
    const resolved = resolvedOut.resolved;

    // Remote authority -> forward via mesh (reserves local proxy flight if peer available).
    if (resolved.isRemote) {
      return this.forwardRemoteDispatch(resolved.session, req, trace);
    }

    // Stage 2: Identify harness (honest mismatch vs required vs ambiguous).
    const effectiveReq: NormalizedDeliveryRequest =
      resolved.session.metadata.forceFork === true && req.mode !== "new"
        ? { ...req, mode: "fork" }
        : req;

    const idOut = await this.stageIdentify(resolved, effectiveReq, trace);
    if (!idOut.ok) {
      return this.failResult(trace, idOut.error, effectiveReq.requestId, resolved.session.id ? resolved.session : undefined);
    }
    const identity = idOut.identity;

    // Persist or mint the canonical session row BEFORE per-session serialization.
    // Critically: `fork` and `new` on an existing session ALWAYS mint a NEW child Session row
    // (linked via `forkedFrom`) so the parent's `native_id` is NEVER overwritten.
    const isBranching = !resolved.isNew && (effectiveReq.mode === "fork" || effectiveReq.mode === "new");
    const canonicalSession = this.ensureCanonicalSession(resolved, identity, effectiveReq, isBranching);

    // Serialize per-session execution so concurrent requests never race to open two writers.
    return this.serializeSession(canonicalSession.id, async () => {
      return this.executeSessionDispatch(canonicalSession, resolved.session, identity, effectiveReq, isBranching, trace);
    });
  }

  private async executeSessionDispatch(
    session: Session,
    parentSession: Session,
    identity: HarnessIdentity,
    req: NormalizedDeliveryRequest,
    isBranching: boolean,
    trace: DispatchTrace,
  ): Promise<DispatchResult> {
    // Merge policy tighten-only BEFORE adapter selection or opening.
    const policyRes = mergeTightenOnlyPolicy(session.policy, req.policy);
    if (!policyRes.ok) {
      return this.failResult(
        trace,
        makeError("policy_denied", { message: policyRes.reason }),
        req.requestId,
        session,
      );
    }
    const effectivePolicy = policyRes.policy;
    const effectiveRuntime: RuntimeConfig = {
      ...session.requestedRuntime,
      ...req.runtime,
    };

    // Stage 3a: Select adapter and probe live surfaces.
    // When branching (`fork` / `new`), we intentionally open a fresh child handle rather than reusing parent's live handle.
    const selectOut = await this.stageSelectAdapter(session, parentSession, identity, req, isBranching, trace);
    if (!selectOut.ok) {
      return this.failResult(trace, selectOut.error, req.requestId, session);
    }
    const { adapter, existingHandle } = selectOut;

    // Stage 3b: Run guards (policy, activity, custom guards) and collect launch constraints.
    const guardStart = Date.now();
    let constraints: LaunchConstraints = {};
    for (const guard of this.registry.getGuards()) {
      const decision = await guard.check({
        session,
        identity,
        adapter,
        handle: existingHandle,
        request: req,
        effectivePolicy,
      });
      if (!decision.allow) {
        addStep(trace, "guard", guard.id, `denied:${decision.code}`, Date.now() - guardStart, decision.details);
        return this.failResult(
          trace,
          makeError(decision.code, {
            message: decision.message,
            hint: decision.hint,
            details: decision.details,
          }),
          req.requestId,
          session,
        );
      }
      if (decision.constraints) {
        constraints = { ...constraints, ...decision.constraints };
      }
    }
    addStep(trace, "guard", "pipeline", "allowed", Date.now() - guardStart);

    // Stage 3c: Reserve flight in SQLite BEFORE opening or writing any bytes.
    const reserveStart = Date.now();
    const conversationId = req.conversationId ?? `conv:${session.id}`;
    const reservation = this.store.reserveFlight({
      sessionId: session.id,
      conversationId,
      senderId: req.senderId,
      body: req.body,
      mode: req.mode,
      requestId: req.requestId,
      requestHash: req.requestHash,
      ownerEpoch: this.ownerEpoch,
      metadata: req.metadata,
    });
    addStep(trace, "reserve", "core.store", reservation.status, Date.now() - reserveStart);

    if (reservation.status === "hash_mismatch") {
      return this.failResult(
        trace,
        makeError("invalid_request", {
          message: `requestId "${req.requestId}" was already used with a different payload.`,
        }),
        req.requestId,
        session,
      );
    }

    if (reservation.status === "existing") {
      // NEVER reach adapter.send() on an existing non-rearmed reservation!
      return this.replayExistingFlight(reservation.flight, trace);
    }

    const { message, flight } = reservation;
    this.events.emit({
      type: "flight.reserved",
      flightId: flight.id,
      sessionId: session.id,
      requestId: flight.requestId,
    });

    // Stage 3d: Open handle if no live handle exists (or if branching).
    let handle = existingHandle;
    if (!handle) {
      if (!adapter.open) {
        this.failPreSendFlight(flight.id, session.id, "no_adapter", `Adapter "${adapter.id}" cannot open cold sessions`);
        return this.failResult(
          trace,
          makeError("no_adapter", { message: `Adapter "${adapter.id}" cannot open cold sessions.` }),
          req.requestId,
          session,
          this.store.getFlight(flight.id) ?? flight,
        );
      }
      const openStart = Date.now();
      try {
        // When forking, pass the parent's identity (which carries parent nativeId) while session is the child row.
        const openIdentity: HarnessIdentity = isBranching
          ? {
              ...identity,
              nativeId: req.mode === "fork" ? (parentSession.nativeId ?? identity.nativeId) : null,
            }
          : identity;
        handle = await adapter.open({
          session,
          identity: openIdentity,
          mode: req.mode,
          runtime: effectiveRuntime,
          policy: effectivePolicy,
          constraints,
          location: req.surface?.location,
        });
        addStep(trace, "open", adapter.id, "opened", Date.now() - openStart, { location: handle.location });
      } catch (err) {
        const failure = toDispatchFailure(err, { postWire: false });
        addStep(trace, "open", adapter.id, `failed:${failure.code}`, Date.now() - openStart);
        this.failPreSendFlight(flight.id, session.id, failure.code, failure.message);
        return this.failResult(trace, failure, req.requestId, session, this.store.getFlight(flight.id) ?? flight);
      }
    }

    // Bind nativeId immediately if open() already observed one (and never onto parent!).
    if (handle.nativeId && !session.nativeId) {
      this.store.bindSessionNativeId(session.id, handle.nativeId);
    }
    this.store.updateSessionStatus(session.id, "live");
    this.events.emit({
      type: "session.status",
      sessionId: session.id,
      status: "live",
      nativeId: handle.nativeId ?? session.nativeId,
    });

    // Stage 3e: Deliver (transition reserved -> dispatched in beforeWrite, then async TurnEvent sink).
    const deliverStart = Date.now();
    let wireCrossed = false;
    let bufferedDeltas = "";
    const activeHandle = handle;

    // Only arm a turn watchdog when the caller explicitly specifies timeoutMs;
    // never kill healthy turns by default, and never interrupt while waiting on an operator gate.
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const armWatchdog = (ms: number) => {
      watchdog = setTimeout(() => {
        const current = this.store.getFlight(flight.id);
        if (!current || isTerminalFlightState(current.state)) return;
        // Pause deadline while waiting on an open operator gate.
        if (current.state === "waiting" && this.store.listOpenGates(session.id).length > 0) {
          armWatchdog(ms);
          return;
        }
        void adapter.interrupt?.(activeHandle, this.activeRunsByFlight.get(flight.id)?.nativeTurnId).catch(() => {});
        this.activeRunsByFlight.delete(flight.id);
        if (this.activeRunsBySession.get(session.id)?.flightId === flight.id) {
          this.activeRunsBySession.delete(session.id);
        }
        this.store.expireOpenGatesForFlight(flight.id);
        const timedOut = this.store.transitionFlight(flight.id, "uncertain", {
          adapterId: adapter.id,
          errorCode: "uncertain_delivery",
          errorMessage: `Turn exceeded explicit timeout (${ms}ms); interrupt requested.`,
        });
        this.store.updateSessionStatus(session.id, "idle");
        if (timedOut) {
          this.events.emit({
            type: "flight.state",
            flightId: flight.id,
            sessionId: session.id,
            state: "uncertain",
            adapterId: adapter.id,
          });
          this.notifyFlightWaiters(timedOut);
        }
      }, Math.max(MIN_WATCHDOG_TIMEOUT_MS, ms));
      if (typeof watchdog.unref === "function") watchdog.unref();
    };
    if (req.timeoutMs !== null) {
      armWatchdog(req.timeoutMs);
    }

    const runEntry: ActiveRun = {
      flightId: flight.id,
      sessionId: session.id,
      adapter,
      handle: activeHandle,
      watchdog,
    };
    this.activeRunsByFlight.set(flight.id, runEntry);
    this.activeRunsBySession.set(session.id, runEntry);

    const sink = (event: TurnEvent): void => {
      this.handleTurnEvent(flight.id, session.id, adapter.id, event, () => bufferedDeltas, (d) => {
        bufferedDeltas += d;
      });
    };

    try {
      const sendRes = await adapter.send(
        activeHandle,
        {
          flightId: flight.id,
          messageId: message.id,
          sessionId: session.id,
          body: req.body,
          mode: req.mode,
          senderId: req.senderId,
          runtime: effectiveRuntime,
          policy: effectivePolicy,
          constraints,
          beforeWrite: async () => {
            wireCrossed = true;
            const transitioned = this.store.transitionFlight(flight.id, "dispatched", {
              adapterId: adapter.id,
            });
            if (!transitioned) {
              throw makeError("internal_error", {
                message: `Flight "${flight.id}" could not transition reserved -> dispatched`,
                nothingSent: true,
              });
            }
            this.events.emit({
              type: "flight.state",
              flightId: flight.id,
              sessionId: session.id,
              state: "dispatched",
              adapterId: adapter.id,
            });
          },
        },
        sink,
      );

      if (!sendRes.accepted) {
        addStep(trace, "deliver", adapter.id, `refused:${sendRes.code}`, Date.now() - deliverStart);
        if (watchdog) clearTimeout(watchdog);
        this.activeRunsByFlight.delete(flight.id);
        this.activeRunsBySession.delete(session.id);

        if (sendRes.nothingSent && !wireCrossed) {
          this.failPreSendFlight(flight.id, session.id, sendRes.code, sendRes.message);
          const err = makeError(sendRes.code, {
            message: sendRes.message,
            nothingSent: true,
            uncertain: false,
            details: sendRes.details,
          });
          return this.failResult(trace, err, req.requestId, this.store.getSession(session.id) ?? session, this.store.getFlight(flight.id) ?? flight);
        }

        // Input crossed the wire (or adapter could not guarantee nothingSent).
        const targetState = sendRes.code === "uncertain_delivery" || wireCrossed ? "uncertain" : "failed";
        this.store.transitionFlight(flight.id, targetState, {
          adapterId: adapter.id,
          errorCode: targetState === "uncertain" ? "uncertain_delivery" : sendRes.code,
          errorMessage: sendRes.message,
        });
        this.store.updateSessionStatus(session.id, "idle");
        const updatedFlight = this.store.getFlight(flight.id) ?? flight;
        this.notifyFlightWaiters(updatedFlight);
        const err = makeError(targetState === "uncertain" ? "uncertain_delivery" : sendRes.code, {
          message: sendRes.message,
          nothingSent: false,
          uncertain: targetState === "uncertain",
          details: sendRes.details,
        });
        return this.failResult(trace, err, req.requestId, this.store.getSession(session.id) ?? session, updatedFlight);
      }

      // Accepted! Bind nativeId immediately if sendRes returned one.
      if (sendRes.nativeId) {
        const curSess = this.store.getSession(session.id);
        if (curSess && curSess.nativeId !== sendRes.nativeId) {
          this.store.bindSessionNativeId(session.id, sendRes.nativeId);
        }
      }

      // Ensure flight transitioned to `running` (unless sink already transitioned to running/waiting/completed).
      const currentFlight = this.store.getFlight(flight.id)!;
      if (currentFlight.state === "reserved") {
        // Adapter forgot to call beforeWrite — enforce transition cleanly.
        this.store.transitionFlight(flight.id, "dispatched", { adapterId: adapter.id });
      }
      const afterDispatch = this.store.getFlight(flight.id)!;
      if (afterDispatch.state === "dispatched") {
        this.store.transitionFlight(flight.id, "running", {
          adapterId: adapter.id,
          nativeTurnId: sendRes.nativeTurnId ?? null,
        });
        this.events.emit({
          type: "flight.state",
          flightId: flight.id,
          sessionId: session.id,
          state: "running",
          adapterId: adapter.id,
        });
      }

      // Fire-and-forget structured delivery (channel / external surface / steer / queue):
      // record honestly as terminal `delivered` instead of falsely marking `completed` with null output!
      if (sendRes.deliveredOnly) {
        if (watchdog) clearTimeout(watchdog);
        this.activeRunsByFlight.delete(flight.id);
        if (this.activeRunsBySession.get(session.id)?.flightId === flight.id) {
          this.activeRunsBySession.delete(session.id);
        }
        const deliveredFlight = this.store.transitionFlight(flight.id, "delivered", {
          adapterId: adapter.id,
          nativeTurnId: sendRes.nativeTurnId ?? null,
        });
        this.store.updateSessionStatus(session.id, "idle");
        if (deliveredFlight) {
          this.events.emit({
            type: "flight.state",
            flightId: flight.id,
            sessionId: session.id,
            state: "delivered",
            adapterId: adapter.id,
          });
          this.notifyFlightWaiters(deliveredFlight);
        }
      } else if (sendRes.immediateComplete) {
        this.handleTurnEvent(
          flight.id,
          session.id,
          adapter.id,
          {
            type: "ended",
            status: "completed",
            output: sendRes.immediateOutput ?? null,
            nativeId: sendRes.nativeId ?? null,
          },
          () => bufferedDeltas,
          () => {},
        );
      }

      // Update agent active route pointer if this session belongs to an agent.
      const finalSession = this.store.getSession(session.id) ?? session;
      if (finalSession.agentId) {
        this.store.setAgentActiveSession(finalSession.agentId, finalSession.id);
      }

      const finalFlight = this.store.getFlight(flight.id)!;
      addStep(trace, "deliver", adapter.id, `accepted:${finalFlight.state}`, Date.now() - deliverStart);

      this.events.emit({
        type: "dispatch.completed",
        ok: true,
        requestId: req.requestId,
        flightId: finalFlight.id,
        sessionId: finalSession.id,
      });

      return {
        ok: true,
        session: finalSession,
        message,
        flight: finalFlight,
        adapterId: adapter.id,
        replayed: false,
        trace,
      };
    } catch (err) {
      if (watchdog) clearTimeout(watchdog);
      this.activeRunsByFlight.delete(flight.id);
      this.activeRunsBySession.delete(session.id);
      const failure = toDispatchFailure(err, { postWire: wireCrossed });
      addStep(trace, "deliver", adapter.id, `error:${failure.code}`, Date.now() - deliverStart);
      if (wireCrossed) {
        this.store.transitionFlight(flight.id, "uncertain", {
          adapterId: adapter.id,
          errorCode: "uncertain_delivery",
          errorMessage: failure.message,
        });
        this.store.updateSessionStatus(session.id, "idle");
        const uf = this.store.getFlight(flight.id);
        if (uf) this.notifyFlightWaiters(uf);
      } else {
        this.failPreSendFlight(flight.id, session.id, failure.code, failure.message);
      }
      return this.failResult(trace, failure, req.requestId, this.store.getSession(session.id) ?? session, this.store.getFlight(flight.id) ?? flight);
    }
  }

  // -------------------------------------------------------------------------
  // Async TurnEvent sink handler
  // -------------------------------------------------------------------------

  private handleTurnEvent(
    flightId: string,
    sessionId: string,
    adapterId: string,
    event: TurnEvent,
    getBufferedDeltas: () => string,
    appendDelta: (text: string) => void,
  ): void {
    switch (event.type) {
      case "bound": {
        const sess = this.store.getSession(sessionId);
        if (sess && (sess.nativeId !== event.nativeId || event.observedRuntime)) {
          const bound = this.store.bindSessionNativeId(sessionId, event.nativeId, {
            nativeHome: event.nativeHome,
            observedRuntime: event.observedRuntime,
          });
          if (bound.ok) {
            this.events.emit({
              type: "session.status",
              sessionId,
              status: sess.status,
              nativeId: event.nativeId,
            });
          }
        }
        return;
      }

      case "accepted": {
        const cur = this.store.getFlight(flightId);
        if (cur && cur.state === "dispatched") {
          this.store.transitionFlight(flightId, "running", {
            adapterId,
            nativeTurnId: event.nativeTurnId ?? null,
          });
          this.events.emit({
            type: "flight.state",
            flightId,
            sessionId,
            state: "running",
            adapterId,
          });
        }
        const run = this.activeRunsByFlight.get(flightId);
        if (run && event.nativeTurnId) {
          this.activeRunsByFlight.set(flightId, { ...run, nativeTurnId: event.nativeTurnId });
          this.activeRunsBySession.set(sessionId, { ...run, nativeTurnId: event.nativeTurnId });
        }
        return;
      }

      case "delta": {
        appendDelta(event.text);
        this.events.emit({
          type: "turn.delta",
          flightId,
          sessionId,
          text: event.text,
        });
        return;
      }

      case "waiting": {
        const gate = this.store.openGate({
          id: event.gateId,
          flightId,
          sessionId,
          kind: event.kind,
          prompt: event.prompt,
          options: event.options,
          metadata: event.metadata,
        });
        this.store.transitionFlight(flightId, "waiting", { adapterId });
        this.events.emit({ type: "gate.opened", gate });
        this.events.emit({
          type: "flight.state",
          flightId,
          sessionId,
          state: "waiting",
          adapterId,
        });
        return;
      }

      case "ended": {
        const active = this.activeRunsByFlight.get(flightId);
        if (active) {
          if (active.watchdog) clearTimeout(active.watchdog);
          this.activeRunsByFlight.delete(flightId);
          if (this.activeRunsBySession.get(sessionId)?.flightId === flightId) {
            this.activeRunsBySession.delete(sessionId);
          }
        }
        const output = event.output !== undefined ? event.output : (getBufferedDeltas() || null);
        const finalized = this.store.finalizeFlight(flightId, event.status, {
          output,
          errorCode: event.status === "failed" ? (event.errorCode ?? "turn_failed") : event.status === "cancelled" ? "cancelled" : null,
          errorMessage: event.errorMessage ?? null,
          nativeId: event.nativeId ?? null,
          observedRuntime: event.observedRuntime,
          sessionStatus: "idle",
        });
        if (finalized) {
          this.events.emit({
            type: "flight.state",
            flightId,
            sessionId,
            state: finalized.flight.state,
            adapterId,
          });
          this.events.emit({
            type: "session.status",
            sessionId,
            status: "idle",
            nativeId: this.store.getSession(sessionId)?.nativeId ?? null,
          });
          this.notifyFlightWaiters(finalized.flight);
        }
        return;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Stage 1: Resolve session
  // -------------------------------------------------------------------------

  private async stageResolve(
    target: SessionTarget,
    readOnly: boolean,
    trace: DispatchTrace,
  ): Promise<{ readonly ok: true; readonly resolved: ResolvedSession } | { readonly ok: false; readonly error: ReturnType<typeof makeError> }> {
    const ctx = this.resolverCtx(readOnly);
    for (const resolver of this.registry.getResolvers()) {
      const t0 = Date.now();
      const out = await resolver.resolve(target, ctx);
      if (!out) {
        addStep(trace, "resolve", resolver.id, "miss", Date.now() - t0);
        continue;
      }
      if (out.status === "resolved") {
        addStep(trace, "resolve", resolver.id, `resolved:${out.resolved.matchedBy}`, Date.now() - t0, {
          sessionId: out.resolved.session.id || "(new)",
          isRemote: out.resolved.isRemote,
        });
        return { ok: true, resolved: out.resolved };
      }
      if (out.status === "ambiguous") {
        addStep(trace, "resolve", resolver.id, "ambiguous", Date.now() - t0, { count: out.candidates.length });
        const harnesses = [...new Set(out.candidates.map((c) => c.harness).filter(Boolean))];
        if (harnesses.length > 1) {
          return {
            ok: false,
            error: makeError("ambiguous_harness", {
              message: out.reason,
              details: { harnesses, candidates: out.candidates.map((c) => ({ id: c.id, harness: c.harness })) },
            }),
          };
        }
        return {
          ok: false,
          error: makeError("ambiguous_session", {
            message: out.reason,
            details: { candidates: out.candidates.map((c) => ({ id: c.id, harness: c.harness, projectDir: c.projectDir })) },
          }),
        };
      }
      if (out.status === "not_found") {
        addStep(trace, "resolve", resolver.id, "not_found", Date.now() - t0);
        return { ok: false, error: makeError("session_not_found", { message: out.reason }) };
      }
    }

    // Check if an explicit remote host wasn't matched by any resolver.
    const host = extractTargetHost(target);
    if (host && !isLocalHost(host, ctx)) {
      return {
        ok: false,
        error: makeError("remote_unavailable", {
          message: `No peer found for host "${host}".`,
          details: { host },
        }),
      };
    }

    return { ok: false, error: makeError("session_not_found") };
  }

  // -------------------------------------------------------------------------
  // Stage 2: Identify harness
  // -------------------------------------------------------------------------

  private async stageIdentify(
    resolved: ResolvedSession,
    req: NormalizedDeliveryRequest | undefined,
    trace: DispatchTrace,
  ): Promise<{ readonly ok: true; readonly identity: HarnessIdentity } | { readonly ok: false; readonly error: ReturnType<typeof makeError> }> {
    const requestedHarness = req?.harness ?? (req?.target.kind === "native" || req?.target.kind === "project" ? req.target.harness ?? null : null);
    const knownHarness = resolved.session.harness || resolved.candidateHarness || null;

    // Detect explicit harness mismatch cleanly (NEVER misreport as ambiguous_harness!).
    if (knownHarness && requestedHarness && knownHarness !== requestedHarness) {
      addStep(trace, "identify", "pipeline", "harness_mismatch", 0, {
        expectedHarness: knownHarness,
        requestedHarness,
      });
      return {
        ok: false,
        error: makeError("harness_mismatch", {
          details: { expectedHarness: knownHarness, requestedHarness },
        }),
      };
    }

    const targetHarness = knownHarness ?? requestedHarness ?? this.defaultHarness;
    if (targetHarness) {
      const provider = this.registry.getProvider(targetHarness);
      if (!provider) {
        addStep(trace, "identify", "pipeline", "unsupported_harness", 0, { harness: targetHarness });
        return {
          ok: false,
          error: makeError("unsupported_harness", { details: { harness: targetHarness } }),
        };
      }
      const t0 = Date.now();
      const identity = await provider.identify(resolved.session, req);
      addStep(trace, "identify", `provider.${provider.harness}`, identity ? "identified" : "not_matched", Date.now() - t0);
      if (!identity) {
        return {
          ok: false,
          error: makeError("session_not_found", {
            message: `Provider "${targetHarness}" could not identify or initialize this session.`,
          }),
        };
      }
      if (identity.blockedReason) {
        return {
          ok: false,
          error: makeError(identity.blockedReason.code, {
            message: identity.blockedReason.message,
            details: identity.blockedReason.location ? { location: identity.blockedReason.location } : undefined,
          }),
        };
      }
      return { ok: true, identity };
    }

    // No harness specified at all.
    // For brand-new project/agent targets with no nativeId, NEVER query every provider to avoid
    // falsely reporting "ambiguous_harness" across all installed harnesses — report `harness_required`!
    if (resolved.isNew && !resolved.session.nativeId) {
      addStep(trace, "identify", "pipeline", "harness_required", 0);
      return {
        ok: false,
        error: makeError("harness_required", {
          details: { availableHarnesses: this.registry.getAllProviders().map((p) => p.harness) },
        }),
      };
    }

    // Existing nativeId with unknown harness: ask all providers to find actual evidence.
    const matches: HarnessIdentity[] = [];
    for (const provider of this.registry.getAllProviders()) {
      const t0 = Date.now();
      const id = await provider.identify(resolved.session, req);
      addStep(trace, "identify", `provider.${provider.harness}`, id ? `match:${id.confidence}` : "miss", Date.now() - t0);
      if (id) matches.push(id);
    }

    if (matches.length === 0) {
      return { ok: false, error: makeError("session_not_found", { message: "No harness provider recognized this session." }) };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        error: makeError("ambiguous_harness", {
          details: { harnesses: matches.map((m) => m.harness) },
        }),
      };
    }
    const only = matches[0]!;
    if (only.blockedReason) {
      return {
        ok: false,
        error: makeError(only.blockedReason.code, {
          message: only.blockedReason.message,
          details: only.blockedReason.location ? { location: only.blockedReason.location } : undefined,
        }),
      };
    }
    return { ok: true, identity: only };
  }

  // -------------------------------------------------------------------------
  // Stage 3a: Select adapter (probe live surfaces first, fail closed on probe errors & conflicts)
  // -------------------------------------------------------------------------

  private async stageSelectAdapter(
    session: Session,
    parentSession: Session,
    identity: HarnessIdentity,
    req: NormalizedDeliveryRequest,
    isBranching: boolean,
    trace: DispatchTrace,
  ): Promise<
    | { readonly ok: true; readonly adapter: DeliveryAdapter; readonly existingHandle: AdapterHandle | null }
    | { readonly ok: false; readonly error: ReturnType<typeof makeError> }
  > {
    const adapters = this.registry.getAdaptersForHarness(identity.harness);
    if (adapters.length === 0) {
      return { ok: false, error: makeError("no_adapter", { details: { harness: identity.harness } }) };
    }

    // For fork / new, select the highest-priority adapter that supports the branching capability.
    if (isBranching) {
      const capKey = req.mode === "fork" ? "canFork" : "canSpawn";
      const candidates = adapters.filter((a) => {
        if (req.surface && a.id !== req.surface.adapterId) return false;
        return a.capabilities[capKey] && Boolean(a.open);
      });
      if (candidates.length === 0) {
        return {
          ok: false,
          error: makeError("mode_unsupported", { details: { mode: req.mode, harness: identity.harness } }),
        };
      }
      const chosen = candidates[0]!;
      addStep(trace, "select", chosen.id, `selected:${req.mode}`, 0);
      return { ok: true, adapter: chosen, existingHandle: null };
    }

    // Probe all matching adapters to find live surfaces, conflicts, or probe failures.
    const liveMatches: Array<{ readonly adapter: DeliveryAdapter; readonly handle: AdapterHandle }> = [];
    const conflictSurfaces: SurfaceChoice[] = [];
    const probeFailures: Array<{ readonly adapterId: string; readonly reason: string; readonly location?: string }> = [];

    for (const adapter of adapters) {
      if (req.surface && adapter.id !== req.surface.adapterId) continue;
      const t0 = Date.now();
      const probe = await safeProbe(adapter, session, identity);
      addStep(trace, "select", adapter.id, `probe:${probe.state}`, Date.now() - t0);

      if (probe.state === "live") {
        if (req.surface?.location && probe.handle.location !== req.surface.location) {
          continue;
        }
        liveMatches.push({ adapter, handle: probe.handle });
      } else if (probe.state === "conflict") {
        // If caller explicitly pinned a surface location, check if one of the surfaces matches.
        if (req.surface?.location) {
          const picked = probe.surfaces.find(
            (s) => s.adapterId === req.surface!.adapterId && s.location === req.surface!.location,
          );
          if (picked) {
            liveMatches.push({
              adapter,
              handle: {
                adapterId: adapter.id,
                harness: adapter.harness,
                surfaceTier: adapter.surfaceTier,
                sessionId: session.id,
                nativeId: session.nativeId,
                location: picked.location,
                activity: picked.activity,
                pid: picked.pid,
              },
            });
            continue;
          }
        }
        conflictSurfaces.push(...probe.surfaces);
      } else if (probe.state === "unavailable") {
        probeFailures.push({ adapterId: adapter.id, reason: probe.reason, location: probe.location });
      }
    }

    if (conflictSurfaces.length > 0 && liveMatches.length === 0) {
      return {
        ok: false,
        error: makeError("multiple_surfaces", {
          details: { surfaces: conflictSurfaces },
        }),
      };
    }

    if (liveMatches.length > 1) {
      // Multiple distinct live surfaces — prefer protocol tier ONLY if all live matches are
      // strictly distinct tiers and there is a single protocol surface? No — fail closed cleanly
      // whenever >1 live surface holds the same session, returning SurfaceChoice[]!
      const choices: SurfaceChoice[] = liveMatches.map(({ adapter, handle }) => ({
        adapterId: adapter.id,
        surfaceTier: adapter.surfaceTier,
        location: handle.location,
        activity: handle.activity,
        pid: handle.pid,
      }));
      return {
        ok: false,
        error: makeError("multiple_surfaces", { details: { surfaces: choices } }),
      };
    }

    if (liveMatches.length === 1) {
      const only = liveMatches[0]!;
      if (!supportsMode(only.adapter, req.mode, true)) {
        return {
          ok: false,
          error: makeError("mode_unsupported", {
            details: { mode: req.mode, adapterId: only.adapter.id },
          }),
        };
      }
      return { ok: true, adapter: only.adapter, existingHandle: only.handle };
    }

    // No live handle answered.
    // CRITICAL SAFETY GATE:
    // 1. If an external live process holds this session, NEVER fall through to cold `--resume`!
    if (identity.externalLivePids.length > 0) {
      return {
        ok: false,
        error: makeError("live_session_not_attachable", {
          details: {
            pids: identity.externalLivePids,
            location: `pid:${identity.externalLivePids.join(",")}`,
          },
        }),
      };
    }

    // 2. If a probe FAILED (error/timeout/unverified) on an existing session with a nativeId,
    // fail closed as `surface_unavailable` rather than blindly falling through to cold resume!
    if (probeFailures.length > 0 && session.nativeId) {
      const first = probeFailures[0]!;
      return {
        ok: false,
        error: makeError("surface_unavailable", {
          message: `Surface probe failed for ${first.adapterId}: ${first.reason}`,
          details: { failures: probeFailures },
        }),
      };
    }

    // Cold path: resume an existing native session OR spawn a fresh one.
    // Exclude any adapter whose probe already reported `unavailable` (e.g., missing binary or failed probe).
    const unavailableIds = new Set(probeFailures.map((f) => f.adapterId));
    const needsResume = Boolean(session.nativeId || parentSession.nativeId);
    const coldCandidates = adapters.filter((a) => {
      if (unavailableIds.has(a.id)) return false;
      if (req.surface && a.id !== req.surface.adapterId) return false;
      if (!a.open) return false;
      if (needsResume) return a.capabilities.canResume && identity.resumable;
      return a.capabilities.canSpawn;
    });

    if (coldCandidates.length === 0) {
      if (probeFailures.length > 0) {
        const first = probeFailures[0]!;
        return {
          ok: false,
          error: makeError("surface_unavailable", {
            message: `${first.adapterId}: ${first.reason}`,
            details: { failures: probeFailures },
          }),
        };
      }
      return {
        ok: false,
        error: makeError("no_adapter", {
          message: needsResume
            ? `No resumable adapter is available for ${identity.harness} session.`
            : `No spawnable adapter is available for ${identity.harness}.`,
          details: { harness: identity.harness, needsResume },
        }),
      };
    }

    const chosen = coldCandidates[0]!;
    if (!supportsMode(chosen, req.mode, false)) {
      return {
        ok: false,
        error: makeError("mode_unsupported", { details: { mode: req.mode, adapterId: chosen.id } }),
      };
    }
    return { ok: true, adapter: chosen, existingHandle: null };
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private ensureCanonicalSession(
    resolved: ResolvedSession,
    identity: HarnessIdentity,
    req: NormalizedDeliveryRequest,
    isBranching: boolean,
  ): Session {
    if (isBranching) {
      // ALWAYS mint a new child session row; NEVER mutate the parent row!
      // Strip forceFork from the minted child so subsequent turns on child.id continue normally.
      const { forceFork: _dropForceFork, ...childMeta } = resolved.session.metadata;
      return this.store.upsertSession({
        authorityNode: this.localNodeId,
        harness: identity.harness,
        nativeId: null,
        nativeHome: identity.nativeHome,
        forkedFrom: resolved.session.id || null,
        agentId: resolved.session.agentId,
        projectDir: resolved.session.projectDir,
        status: "idle",
        policy: resolved.session.policy,
        requestedRuntime: { ...resolved.session.requestedRuntime, ...req.runtime },
        metadata: { ...childMeta, branchedVia: req.mode },
      });
    }

    if (!resolved.isNew && resolved.session.id) {
      // Existing canonical session.
      return resolved.session;
    }

    // First-time persistence for a brand-new or newly-discovered disk session.
    // CRITICAL (I10): persist ONLY the session/agent's own base policy — NEVER merge req.policy here,
    // so tighten-only enforcement in executeSessionDispatch always compares req.policy against the true base!
    return this.store.upsertSession({
      authorityNode: this.localNodeId,
      harness: identity.harness,
      nativeId: identity.nativeId ?? resolved.candidateNativeId ?? null,
      nativeHome: identity.nativeHome,
      agentId: resolved.session.agentId,
      projectDir: resolved.candidateProjectDir ?? resolved.session.projectDir,
      status: "idle",
      policy: resolved.session.policy,
      requestedRuntime: { ...resolved.session.requestedRuntime, ...req.runtime },
      metadata: resolved.session.metadata,
    });
  }

  private async forwardRemoteDispatch(
    remoteSession: Session,
    req: NormalizedDeliveryRequest,
    trace: DispatchTrace,
  ): Promise<DispatchResult> {
    const peer = this.store.getPeer(remoteSession.authorityNode);
    if (!peer || !this.forwarder) {
      return this.failResult(
        trace,
        makeError("remote_unavailable", {
          message: `Peer "${remoteSession.authorityNode}" is not registered or mesh forwarder is not configured.`,
        }),
        req.requestId,
      );
    }
    if (peer.trustState !== "trusted") {
      return this.failResult(
        trace,
        makeError("policy_denied", {
          message: `Peer "${peer.nodeId}" is not trusted (trustState=${peer.trustState}).`,
        }),
        req.requestId,
      );
    }

    const t0 = Date.now();
    const res = await this.forwarder.forwardDispatch(peer, req, trace);
    addStep(trace, "mesh", peer.nodeId, res.ok ? "forwarded" : `failed:${res.error.code}`, Date.now() - t0);
    if (res.ok) {
      this.remoteFlightPeers.set(res.flight.id, peer.nodeId);
    }
    return res;
  }

  private replayExistingFlight(flight: Flight, trace: DispatchTrace): DispatchResult {
    const session = this.store.getSession(flight.sessionId);
    const message = this.store.getMessage(flight.messageId);

    if (flight.state === "uncertain") {
      return this.failResult(
        trace,
        makeError("uncertain_delivery", {
          message: flight.errorMessage ?? "Previous attempt crossed the wire without confirmation.",
          nothingSent: false,
          uncertain: true,
        }),
        flight.requestId,
        session ?? undefined,
        flight,
      );
    }

    if (flight.state === "failed" || flight.state === "cancelled") {
      return this.failResult(
        trace,
        makeError(flight.errorCode ?? (flight.state === "cancelled" ? "cancelled" : "turn_failed"), {
          message: flight.errorMessage ?? `Flight ${flight.id} ended in state "${flight.state}".`,
          nothingSent: flight.dispatchedAt === null,
          uncertain: false,
        }),
        flight.requestId,
        session ?? undefined,
        flight,
      );
    }

    if (!session || !message) {
      return this.failResult(trace, makeError("internal_error", { message: "Stored flight is missing session or message" }), flight.requestId);
    }

    return {
      ok: true,
      session,
      message,
      flight,
      adapterId: flight.adapterId ?? "replayed",
      replayed: true,
      trace,
    };
  }

  private failPreSendFlight(flightId: string, sessionId: string, code: Flight["errorCode"], message: string): void {
    this.store.transitionFlight(flightId, "failed", {
      errorCode: code ?? "internal_error",
      errorMessage: message,
    });
    this.store.updateSessionStatus(sessionId, "idle");
    const updated = this.store.getFlight(flightId);
    if (updated) this.notifyFlightWaiters(updated);
  }

  private failResult(
    trace: DispatchTrace,
    error: ReturnType<typeof makeError>,
    requestId: string | null,
    session?: Session,
    flight?: Flight,
  ): DispatchResult {
    addStep(trace, "error", "pipeline", error.code, 0);
    this.events.emit({
      type: "dispatch.completed",
      ok: false,
      requestId,
      flightId: flight?.id,
      sessionId: session?.id,
      error,
    });
    return { ok: false, error, session, flight, trace };
  }

  private notifyFlightWaiters(flight: Flight): void {
    if (!isTerminalFlightState(flight.state)) return;
    const waiters = this.flightWaiters.get(flight.id);
    if (!waiters) return;
    for (const fn of [...waiters]) {
      try {
        fn(flight);
      } catch {
        // Ignore waiter errors.
      }
    }
    this.flightWaiters.delete(flight.id);
  }

  private async serializeSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const next = prev.then(() => gate);
    this.sessionQueues.set(sessionId, next);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionQueues.get(sessionId) === next) {
        this.sessionQueues.delete(sessionId);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function normalizeRequest(
  raw: DeliveryRequest,
): { readonly ok: true; readonly request: NormalizedDeliveryRequest } | { readonly ok: false; readonly error: ReturnType<typeof makeError> } {
  if (!raw || typeof raw !== "object" || !raw.target || typeof raw.senderId !== "string" || !raw.senderId.trim()) {
    return { ok: false, error: makeError("invalid_request", { message: "Request requires target and non-empty senderId." }) };
  }
  const body = typeof raw.body === "string" ? raw.body.trim() : "";
  if (!body) {
    return { ok: false, error: makeError("invalid_request", { message: "Message body cannot be empty." }) };
  }
  const mode: DeliveryMode = raw.mode ?? "submit";
  const validModes: readonly DeliveryMode[] = ["submit", "steer", "queue", "draft", "fork", "new"];
  if (!validModes.includes(mode)) {
    return { ok: false, error: makeError("invalid_request", { message: `Invalid delivery mode "${String(mode)}".` }) };
  }
  const requestId = typeof raw.requestId === "string" && raw.requestId.trim() ? raw.requestId.trim() : null;
  const harness = typeof raw.harness === "string" && raw.harness.trim() ? raw.harness.trim() : null;
  const conversationId = typeof raw.conversationId === "string" && raw.conversationId.trim() ? raw.conversationId.trim() : null;
  const timeoutMs =
    typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
      ? raw.timeoutMs
      : null;

  const hashPayload = JSON.stringify({
    target: raw.target,
    body,
    mode,
    harness,
    surface: raw.surface ?? null,
    conversationId,
  });
  const requestHash = createHash("sha256").update(hashPayload).digest("hex").slice(0, 32);

  return {
    ok: true,
    request: {
      target: raw.target,
      body,
      mode,
      senderId: raw.senderId.trim(),
      requestId,
      requestHash,
      conversationId,
      harness,
      surface: raw.surface ?? null,
      policy: raw.policy ?? {},
      runtime: raw.runtime ?? {},
      metadata: raw.metadata ?? {},
      timeoutMs,
    },
  };
}

async function safeProbe(
  adapter: DeliveryAdapter,
  session: Session,
  identity: HarnessIdentity,
): Promise<AdapterProbeResult> {
  try {
    return await adapter.probe(session, identity);
  } catch (err) {
    // NEVER treat a probe exception as "cold/absent"! Fail closed as unavailable.
    return {
      state: "unavailable",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function supportsMode(adapter: DeliveryAdapter, mode: DeliveryMode, isLive: boolean): boolean {
  switch (mode) {
    case "submit":
      return true;
    case "steer":
      return isLive ? adapter.capabilities.canSteer : true;
    case "queue":
      return isLive ? adapter.capabilities.canQueue : true;
    case "draft":
      return adapter.capabilities.canDraft;
    case "fork":
      return adapter.capabilities.canFork;
    case "new":
      return adapter.capabilities.canSpawn;
  }
}

function isTerminalFlightState(state: Flight["state"]): boolean {
  return (
    state === "delivered"
    || state === "completed"
    || state === "failed"
    || state === "cancelled"
    || state === "uncertain"
  );
}

function createTrace(): DispatchTrace {
  return {
    traceId: `tr_${randomUUID().slice(0, 12)}`,
    startedAt: Date.now(),
    steps: [],
  };
}

function addStep(
  trace: DispatchTrace,
  stage: TraceStep["stage"],
  actor: string,
  outcome: string,
  durationMs: number,
  details?: Readonly<Record<string, unknown>>,
): void {
  (trace.steps as TraceStep[]).push({ stage, actor, outcome, durationMs, details });
}
