import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventBus,
  Registry,
  RoutingPipeline,
  ScoutClient,
  ScoutStore,
  startServer,
  syncAgentsFromManifest,
  type AdapterHandle,
  type AdapterOpenInput,
  type AdapterProbeResult,
  type AdapterSendInput,
  type AdapterSendResult,
  type DeliveryAdapter,
  type GateAnswer,
  type HarnessIdentity,
  type HarnessProvider,
  type Session,
  type TurnEventSink,
} from "./index.js";

function createFakeProvider(harness: string, opts: { readonly externalLivePids?: number[] } = {}): HarnessProvider {
  return {
    harness,
    async identify(session: Session): Promise<HarnessIdentity | null> {
      if (session.harness && session.harness !== harness) return null;
      return {
        harness,
        confidence: "explicit",
        nativeId: session.nativeId,
        nativeHome: null,
        resumable: (opts.externalLivePids?.length ?? 0) === 0 && Boolean(session.nativeId),
        livePids: opts.externalLivePids ?? [],
        externalLivePids: opts.externalLivePids ?? [],
      };
    },
  };
}

class FakeAsyncAdapter implements DeliveryAdapter {
  readonly id: string;
  readonly harness: string;
  readonly surfaceTier = "protocol" as const;
  readonly priority: number;
  readonly capabilities = {
    canResume: true,
    canSpawn: true,
    canFork: true,
    canSteer: true,
    canQueue: false,
    canDraft: true,
    canAnswer: true,
    canInterrupt: true,
    canClose: true,
  };

  sendCount = 0;
  openCount = 0;
  lastOpenInput: AdapterOpenInput | null = null;
  probeOverride: ((session: Session, identity: HarnessIdentity) => Promise<AdapterProbeResult>) | null = null;
  sendBehavior:
    | ((handle: AdapterHandle, input: AdapterSendInput, sink: TurnEventSink) => Promise<AdapterSendResult>)
    | null = null;
  answeredGates: Array<{ gateId: string; answer: GateAnswer }> = [];
  private readonly liveHandles = new Map<string, AdapterHandle>();
  private readonly pendingGateSinks = new Map<string, TurnEventSink>();

  constructor(id = "fake-proto", harness = "alpha", priority = 10) {
    this.id = id;
    this.harness = harness;
    this.priority = priority;
  }

  async probe(session: Session, identity: HarnessIdentity): Promise<AdapterProbeResult> {
    if (this.probeOverride) return this.probeOverride(session, identity);
    const live = this.liveHandles.get(session.id);
    if (live) return { state: "live", handle: live };
    return { state: "cold" };
  }

  async open(input: AdapterOpenInput): Promise<AdapterHandle> {
    this.openCount += 1;
    this.lastOpenInput = input;
    const nativeId =
      input.mode === "fork"
        ? `forked_${input.session.id.slice(0, 8)}`
        : input.mode === "new"
          ? `fresh_${input.session.id.slice(0, 8)}`
          : input.identity.nativeId ?? `nat_${input.session.id.slice(0, 8)}`;
    const handle: AdapterHandle = {
      adapterId: this.id,
      harness: this.harness,
      surfaceTier: "protocol",
      sessionId: input.session.id,
      nativeId,
      location: `${this.id}:${input.session.id}`,
      activity: "idle",
    };
    this.liveHandles.set(input.session.id, handle);
    return handle;
  }

  async send(handle: AdapterHandle, input: AdapterSendInput, sink: TurnEventSink): Promise<AdapterSendResult> {
    this.sendCount += 1;
    if (this.sendBehavior) return this.sendBehavior(handle, input, sink);

    await input.beforeWrite();
    queueMicrotask(() => {
      if (handle.nativeId) sink({ type: "bound", nativeId: handle.nativeId });
      sink({ type: "accepted", nativeTurnId: `turn_${this.sendCount}` });
      sink({ type: "delta", text: "hello " });
      sink({ type: "delta", text: input.body });
      sink({ type: "ended", status: "completed", output: `hello ${input.body}`, nativeId: handle.nativeId });
    });
    return { accepted: true, nativeTurnId: `turn_${this.sendCount}`, nativeId: handle.nativeId };
  }

  async answer(_handle: AdapterHandle, gateId: string, answer: GateAnswer): Promise<void> {
    this.answeredGates.push({ gateId, answer });
    const sink = this.pendingGateSinks.get(gateId);
    if (sink) {
      this.pendingGateSinks.delete(gateId);
      queueMicrotask(() => {
        sink({ type: "delta", text: "approved-ok" });
        sink({ type: "ended", status: "completed", output: "approved-ok" });
      });
    }
  }

  registerGateSink(gateId: string, sink: TurnEventSink): void {
    this.pendingGateSinks.set(gateId, sink);
  }
}

function makeHarnessSetup(defaultHarness: string | null = null) {
  const events = new EventBus();
  const store = new ScoutStore({ onChange: (c) => events.emit({ type: "change", change: c }) });
  const registry = new Registry();
  const adapter = new FakeAsyncAdapter("alpha-proto", "alpha", 10);
  registry.registerProvider(createFakeProvider("alpha"));
  registry.registerAdapter(adapter);
  const pipeline = new RoutingPipeline({
    store,
    registry,
    events,
    localNodeId: "node-a",
    localAliases: ["a.local"],
    defaultHarness,
  });
  return { store, registry, events, adapter, pipeline };
}

describe("@openscout/core v2.1 kernel invariants", () => {
  test("I1/I2/I3: concurrent identical (sender, requestId) coalesces to 1 send; payload mismatch rejected; distinct senders isolated", async () => {
    const { pipeline, adapter, store } = makeHarnessSetup();
    const sess = store.upsertSession({
      authorityNode: "node-a",
      harness: "alpha",
      nativeId: "nat-1",
      projectDir: "/tmp/proj",
    });

    // Artificial async delay inside open() to expose any pre-write race window.
    const origOpen = adapter.open.bind(adapter);
    adapter.open = async (inp) => {
      await Bun.sleep(25);
      return origOpen(inp);
    };

    const [r1, r2] = await Promise.all([
      pipeline.dispatch({ target: { kind: "session", id: sess.id }, body: "hi", senderId: "art", requestId: "req-1" }),
      pipeline.dispatch({ target: { kind: "session", id: sess.id }, body: "hi", senderId: "art", requestId: "req-1" }),
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(adapter.sendCount).toBe(1);
    if (r1.ok && r2.ok) {
      expect(r1.flight.id).toBe(r2.flight.id);
      const final = await pipeline.waitForFlight(r1.flight.id, 2_000);
      expect(final?.state).toBe("completed");
      expect(final?.output).toBe("hello hi");
    }

    // Same sender + requestId with DIFFERENT body -> invalid_request (hash mismatch).
    const mismatch = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "different payload",
      senderId: "art",
      requestId: "req-1",
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe("invalid_request");

    // Different sender with same requestId -> allowed & sends cleanly.
    const otherSender = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "hi",
      senderId: "other-user",
      requestId: "req-1",
    });
    expect(otherSender.ok).toBe(true);
    expect(adapter.sendCount).toBe(2);

    // Concurrent same (sender, requestId) with DIFFERENT payload -> second MUST get invalid_request (never hijack first!).
    const [c1, c2] = await Promise.all([
      pipeline.dispatch({ target: { kind: "session", id: sess.id }, body: "first-body", senderId: "art", requestId: "req-conc-mismatch" }),
      pipeline.dispatch({ target: { kind: "session", id: sess.id }, body: "second-body", senderId: "art", requestId: "req-conc-mismatch" }),
    ]);
    expect(c1.ok).toBe(true);
    expect(c2.ok).toBe(false);
    if (!c2.ok) expect(c2.error.code).toBe("invalid_request");

    // Post-wire failure (`dispatched_at IS NOT NULL`) MUST NOT re-arm on retry with same requestId!
    adapter.sendBehavior = async (handle, input, sink) => {
      await input.beforeWrite();
      sink({ type: "ended", status: "failed", errorCode: "turn_failed", errorMessage: "boom post-wire", nativeId: handle.nativeId });
      return { accepted: true, nativeId: handle.nativeId };
    };
    const beforePostWireCount = adapter.sendCount;
    const postWire1 = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "post-wire fail",
      senderId: "art",
      requestId: "req-postwire",
    });
    expect(postWire1.ok).toBe(true);
    expect(adapter.sendCount).toBe(beforePostWireCount + 1);
    const postWireRetry = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "post-wire fail",
      senderId: "art",
      requestId: "req-postwire",
    });
    expect(postWireRetry.ok).toBe(false);
    expect(adapter.sendCount).toBe(beforePostWireCount + 1); // NEVER double-sent!
    store.close();
  });

  test("I4: retryable pre-send failure re-arms cleanly on retry with SAME requestId", async () => {
    const { pipeline, adapter, store } = makeHarnessSetup();
    const sess = store.upsertSession({
      authorityNode: "node-a",
      harness: "alpha",
      nativeId: "nat-retry",
      projectDir: "/tmp/proj",
    });

    let attempt = 0;
    adapter.sendBehavior = async (handle, input, sink) => {
      attempt += 1;
      if (attempt === 1) {
        return { accepted: false, code: "session_busy", message: "Busy right now", nothingSent: true };
      }
      await input.beforeWrite();
      queueMicrotask(() => sink({ type: "ended", status: "completed", output: "second-try-ok", nativeId: handle.nativeId }));
      return { accepted: true, nativeId: handle.nativeId };
    };

    const first = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "retry me",
      senderId: "mobile",
      requestId: "mob-42",
    });
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error.code).toBe("session_busy");
      expect(first.error.nothingSent).toBe(true);
      expect(first.error.retryable).toBe(true);
    }

    const second = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "retry me",
      senderId: "mobile",
      requestId: "mob-42",
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.replayed).toBe(false);
      const done = await pipeline.waitForFlight(second.flight.id, 2_000);
      expect(done?.state).toBe("completed");
      expect(done?.output).toBe("second-try-ok");
    }
    store.close();
  });

  test("I6: async waiting(gate) -> control(answer) -> completed commits reply message and change log", async () => {
    const { pipeline, adapter, store } = makeHarnessSetup();
    const sess = store.upsertSession({
      authorityNode: "node-a",
      harness: "alpha",
      nativeId: "nat-gate",
      projectDir: "/tmp/proj",
    });

    adapter.sendBehavior = async (handle, input, sink) => {
      await input.beforeWrite();
      queueMicrotask(() => {
        sink({ type: "accepted", nativeTurnId: "t-gate" });
        adapter.registerGateSink("gate_perm_1", sink);
        sink({
          type: "waiting",
          gateId: "gate_perm_1",
          kind: "permission",
          prompt: "Allow bash tool?",
          options: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }],
        });
      });
      return { accepted: true, nativeId: handle.nativeId };
    };

    const res = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "run tests",
      senderId: "art",
      conversationId: "conv-1",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    await Bun.sleep(20);
    const openGates = store.listOpenGates(sess.id);
    expect(openGates.length).toBe(1);
    expect(openGates[0]!.id).toBe("gate_perm_1");
    expect(store.getFlight(res.flight.id)?.state).toBe("waiting");

    const answered = await pipeline.control({
      target: { kind: "session", id: sess.id },
      action: "answer",
      senderId: "art",
      gateId: "gate_perm_1",
      answer: { decision: "approve", scope: "once" },
    });
    expect(answered.ok).toBe(true);

    const done = await pipeline.waitForFlight(res.flight.id, 2_000);
    expect(done?.state).toBe("completed");
    expect(done?.output).toBe("approved-ok");

    const msgs = store.listConversationMessages("conv-1");
    expect(msgs.length).toBe(2);
    expect(msgs[0]!.role).toBe("user");
    expect(msgs[1]!.role).toBe("assistant");
    expect(msgs[1]!.replyTo).toBe(msgs[0]!.id);
    expect(store.listChangesSince(0).length).toBeGreaterThan(0);
    store.close();
  });

  test("I7: fork and new mint a new child session row and NEVER overwrite parent nativeId", async () => {
    const { pipeline, store } = makeHarnessSetup();
    const parent = store.upsertSession({
      authorityNode: "node-a",
      harness: "alpha",
      nativeId: "parent-native-uuid",
      projectDir: "/tmp/proj",
    });

    const forked = await pipeline.dispatch({
      target: { kind: "session", id: parent.id },
      body: "explore alternative",
      mode: "fork",
      senderId: "art",
    });
    expect(forked.ok).toBe(true);
    if (!forked.ok) return;

    expect(forked.session.id).not.toBe(parent.id);
    expect(forked.session.forkedFrom).toBe(parent.id);
    expect(forked.session.nativeId).not.toBe("parent-native-uuid");

    // Parent row MUST still hold its original nativeId untouched!
    const parentAfter = store.getSession(parent.id);
    expect(parentAfter?.nativeId).toBe("parent-native-uuid");
    store.close();
  });

  test("I8/I9: read-only inspect, honest harness_mismatch, harness_required, activity_unknown, probe fail-closed, multiple_surfaces", async () => {
    const { pipeline, registry, adapter, store } = makeHarnessSetup();
    registry.registerProvider(createFakeProvider("beta"));

    // Read-only inspect on a project target writes ZERO rows.
    const beforeCount = store.getCounts().sessions;
    const insp = await pipeline.inspect({ kind: "project", dir: "/tmp/new-proj", harness: "alpha" });
    expect(insp.ok).toBe(true);
    expect(store.getCounts().sessions).toBe(beforeCount);

    // Project target with no harness -> harness_required (NOT ambiguous_harness!).
    const noHarness = await pipeline.dispatch({
      target: { kind: "project", dir: "/tmp/new-proj" },
      body: "hello",
      senderId: "art",
    });
    expect(noHarness.ok).toBe(false);
    if (!noHarness.ok) expect(noHarness.error.code).toBe("harness_required");

    // Harness mismatch -> harness_mismatch (NOT ambiguous_harness!).
    const sess = store.upsertSession({
      authorityNode: "node-a",
      harness: "alpha",
      nativeId: "nat-mismatch",
      projectDir: "/tmp/proj",
    });
    const mismatch = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      harness: "beta",
      body: "hello",
      senderId: "art",
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe("harness_mismatch");

    // Probe exception fails closed as surface_unavailable (NEVER falls through to cold resume!).
    adapter.probeOverride = async () => {
      throw new Error("socket EACCES");
    };
    const probeFail = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "hello",
      senderId: "art",
    });
    expect(probeFail.ok).toBe(false);
    if (!probeFail.ok) expect(probeFail.error.code).toBe("surface_unavailable");

    // Activity "unknown" fails closed as activity_unknown on submit.
    adapter.probeOverride = async () => ({
      state: "live",
      handle: {
        adapterId: adapter.id,
        harness: "alpha",
        surfaceTier: "protocol",
        sessionId: sess.id,
        nativeId: sess.nativeId,
        location: "live-1",
        activity: "unknown",
      },
    });
    const unknownAct = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "hello",
      senderId: "art",
    });
    expect(unknownAct.ok).toBe(false);
    if (!unknownAct.ok) expect(unknownAct.error.code).toBe("activity_unknown");

    // Multiple surfaces conflict returns choices; pinning req.surface resolves it cleanly.
    adapter.probeOverride = async () => ({
      state: "conflict",
      reason: "two live processes",
      surfaces: [
        { adapterId: adapter.id, surfaceTier: "protocol", location: "pid:101", activity: "idle", pid: 101 },
        { adapterId: adapter.id, surfaceTier: "protocol", location: "pid:202", activity: "idle", pid: 202 },
      ],
    });
    const multi = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "hello",
      senderId: "art",
    });
    expect(multi.ok).toBe(false);
    if (!multi.ok) expect(multi.error.code).toBe("multiple_surfaces");

    const pinned = await pipeline.dispatch({
      target: { kind: "session", id: sess.id },
      body: "hello pinned",
      surface: { adapterId: adapter.id, location: "pid:202" },
      senderId: "art",
    });
    expect(pinned.ok).toBe(true);
    store.close();
  });

  test("I10/I11: tighten-only policy, manifest reconciliation, boot recovery, and single-writer lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-core-v21-"));
    const dbPath = join(dir, "scout.sqlite");
    const store1 = new ScoutStore({ path: dbPath });
    try {
      // Second writer on same file MUST be rejected by single-writer lockfile.
      expect(() => new ScoutStore({ path: dbPath })).toThrow(/lock/i);

      // Tighten-only policy: cannot weaken read-only -> danger-full-access.
      const registry = new Registry();
      registry.registerProvider(createFakeProvider("alpha"));
      registry.registerAdapter(new FakeAsyncAdapter("alpha-proto", "alpha", 10));
      const pipeline = new RoutingPipeline({ store: store1, registry, localNodeId: "node-a" });

      const sess = store1.upsertSession({
        authorityNode: "node-a",
        harness: "alpha",
        nativeId: "nat-sec",
        projectDir: "/tmp/proj",
        policy: { sandbox: "read-only" },
      });

      const weaken = await pipeline.dispatch({
        target: { kind: "session", id: sess.id },
        body: "escalate",
        policy: { sandbox: "danger-full-access" },
        senderId: "art",
      });
      expect(weaken.ok).toBe(false);
      if (!weaken.ok) expect(weaken.error.code).toBe("policy_denied");

      // Blocker 2 regression: first-spawn on a read-only agent CANNOT loosen policy to danger-full-access!
      store1.upsertAgent({
        id: "ro-agent",
        name: "Read-Only Agent",
        harness: "alpha",
        projectDir: "/tmp/proj",
        policy: { sandbox: "read-only" },
      });
      const firstSpawnWeaken = await pipeline.dispatch({
        target: { kind: "agent", id: "ro-agent" },
        body: "try loosen on first spawn",
        policy: { sandbox: "danger-full-access" },
        senderId: "art",
      });
      expect(firstSpawnWeaken.ok).toBe(false);
      if (!firstSpawnWeaken.ok) expect(firstSpawnWeaken.error.code).toBe("policy_denied");

      // Manifest sync reconciles deletions (ro-agent is unmanaged, a1/a2 are manifest-managed).
      syncAgentsFromManifest(store1, [
        { id: "a1", name: "A1", harness: "alpha", projectDir: "/tmp/p1", aliases: ["first"] },
        { id: "a2", name: "A2", harness: "alpha", projectDir: "/tmp/p2", aliases: ["second"] },
      ]);
      expect(store1.listAgents().length).toBe(3);
      const sync2 = syncAgentsFromManifest(store1, [
        { id: "a1", name: "A1", harness: "alpha", projectDir: "/tmp/p1", aliases: ["first"] },
      ]);
      expect(sync2.removedAgents).toBe(1);
      expect(store1.getAgent("a2")).toBeNull();
      expect(store1.getRoute("global", "second")).toBeNull();

      // Boot recovery transitions orphaned flights cleanly.
      const r1 = store1.reserveFlight({
        sessionId: sess.id,
        conversationId: "c1",
        senderId: "art",
        body: "stuck reserved",
        mode: "submit",
        requestId: "r-stuck-1",
        requestHash: "h1",
        ownerEpoch: "old_epoch",
      });
      expect(r1.status).toBe("created");
      const r2 = store1.reserveFlight({
        sessionId: sess.id,
        conversationId: "c1",
        senderId: "art",
        body: "stuck running",
        mode: "submit",
        requestId: "r-stuck-2",
        requestHash: "h2",
        ownerEpoch: "old_epoch",
      });
      if (r2.status === "created") {
        store1.transitionFlight(r2.flight.id, "dispatched");
        store1.transitionFlight(r2.flight.id, "running");
      }

      const report = store1.recoverOnBoot("new_epoch");
      expect(report.failedReserved).toBe(1);
      expect(report.uncertainInflight).toBe(1);
    } finally {
      store1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("I12: HTTP server enforces JSON Content-Type, rejects foreign Origin, serves /v2/changes, /v2/flights/:id/wait, /v2/fyi", async () => {
    const { pipeline, store } = makeHarnessSetup();
    const sess = store.upsertSession({
      authorityNode: "node-a",
      harness: "alpha",
      nativeId: "nat-http",
      projectDir: "/tmp/proj",
    });
    const server = await startServer({ pipeline, port: 0 });
    try {
      // Foreign Origin rejected 403.
      const evil = await fetch(`${server.url}/v2/health`, {
        headers: { origin: "https://evil.example.com" },
      });
      expect(evil.status).toBe(403);

      // Missing application/json rejected 415.
      const badCt = await fetch(`${server.url}/v2/dispatch`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      });
      expect(badCt.status).toBe(415);

      const client = new ScoutClient({ baseUrl: server.url });
      const res = await client.dispatch({
        target: { kind: "session", id: sess.id },
        body: "via http",
        senderId: "art",
        requestId: "http-1",
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const done = await client.waitForFlight(res.flight.id, 3_000);
        expect(done?.state).toBe("completed");
        expect(done?.output).toBe("hello via http");
      }

      const fyi = await client.sendFyi({
        conversationId: "conv:ops",
        senderId: "art",
        recipients: ["agent-1"],
        body: "FYI deploy done",
      });
      expect(fyi.ok).toBe(true);
      expect(fyi.deliveries.length).toBe(1);

      const changes = await client.listChanges(0);
      expect(changes.changes.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
      store.close();
    }
  });
});
