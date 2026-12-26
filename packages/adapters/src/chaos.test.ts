// Tier 2 Chaos, Concurrency, Crash-Recovery & Adversarial Security Suite.
// Proves core invariants under real multi-process contention, storms, crashes, and hostile inputs.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BaseAdapter, type AdapterConfig, type Prompt } from "@openscout/agent-sessions";
import {
  Registry,
  RoutingPipeline,
  ScoutStore,
  startServer,
  type HarnessIdentity,
  type HarnessProvider,
  type Session,
} from "@openscout/core";
import {
  generateMeshIdentity,
  NonceReplayGuard,
  signMeshRequest,
  verifyMeshRequest,
} from "../../mesh/src/index.js";
import { AgentSessionTransport, createCompatShimHandler } from "./index.js";

class FlakyCrashAdapter extends BaseAdapter {
  readonly type = "flaky-crash";
  static opens = 0;
  static crashOnFirstSend = true;

  constructor(config: AdapterConfig) {
    super(config);
  }
  async start(): Promise<void> {
    FlakyCrashAdapter.opens += 1;
    this.session.providerMeta = { claudeSessionId: `nat_flaky_${FlakyCrashAdapter.opens}` };
    this.setStatus("active");
  }
  send(prompt: Prompt): void {
    const turnId = `t_${Date.now()}`;
    this.emit("event", {
      event: "turn:start",
      sessionId: this.session.id,
      turn: { id: turnId, sessionId: this.session.id, status: "streaming", startedAt: Date.now() },
    });
    if (FlakyCrashAdapter.crashOnFirstSend) {
      FlakyCrashAdapter.crashOnFirstSend = false;
      queueMicrotask(() => {
        this.setStatus("error");
        this.emit("error", new Error("simulated harness crash"));
      });
      return;
    }
    queueMicrotask(() => {
      this.emit("event", { event: "block:delta", sessionId: this.session.id, turnId, blockId: "b1", text: `ok:${prompt.text}` });
      this.emit("event", { event: "turn:end", sessionId: this.session.id, turnId, status: "completed" });
    });
  }
  interrupt(): void {}
  async shutdown(): Promise<void> {
    this.setStatus("closed");
  }
}

describe("Tier 2 Chaos, Concurrency & Adversarial Security", () => {
  test("Chaos-1: 4 real subprocesses racing a stale lockfile NEVER acquire >1 simultaneous writer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-chaos-lock-"));
    const workerScript = join(dir, "worker.ts");
    const storePath = join(import.meta.dir, "..", "..", "core", "src", "store.ts");
    writeFileSync(
      workerScript,
      `
      import { ScoutStore } from ${JSON.stringify(storePath)};
      const [dbPath, startAt] = [process.argv[2]!, Number(process.argv[3])];
      while (Date.now() < startAt) {}
      try {
        const s = new ScoutStore({ path: dbPath });
        console.log("ACQUIRED");
        await Bun.sleep(120);
        s.close();
      } catch {
        console.log("REFUSED");
      }
      `,
    );

    try {
      const deadProc = Bun.spawn(["true"]);
      await deadProc.exited;
      const deadPid = deadProc.pid;
      for (let round = 0; round < 6; round++) {
        const dbPath = join(dir, `round-${round}.sqlite`);
        writeFileSync(`${dbPath}.lock`, `${deadPid}\n`);
        const startAt = Date.now() + 80;
        const results = await Promise.all(
          Array.from({ length: 4 }, async () => {
            const p = Bun.spawn(["bun", workerScript, dbPath, String(startAt)], {
              stdout: "pipe",
              stderr: "pipe",
            });
            return (await new Response(p.stdout).text()).trim();
          }),
        );
        const winners = results.filter((r) => r === "ACQUIRED").length;
        expect(winners).toBe(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Chaos-2: 20-way concurrent storm with same requestId + mixed mismatched payloads sends EXACTLY ONCE", async () => {
    const store = new ScoutStore();
    const registry = new Registry();
    let sends = 0;

    const provider: HarnessProvider = {
      harness: "storm",
      async identify(session: Session): Promise<HarnessIdentity | null> {
        if (session.harness && session.harness !== "storm") return null;
        return {
          harness: "storm",
          confidence: "explicit",
          nativeId: session.nativeId,
          nativeHome: null,
          resumable: Boolean(session.nativeId),
          livePids: [],
          externalLivePids: [],
        };
      },
    };
    registry.registerProvider(provider);
    registry.registerAdapter({
      id: "storm-proto",
      harness: "storm",
      surfaceTier: "protocol",
      priority: 10,
      capabilities: {
        canResume: true,
        canSpawn: true,
        canFork: false,
        canSteer: false,
        canQueue: false,
        canDraft: false,
        canAnswer: false,
        canInterrupt: false,
        canClose: false,
      },
      async probe() {
        return { state: "cold" };
      },
      async open(input) {
        await Bun.sleep(15);
        return {
          adapterId: "storm-proto",
          harness: "storm",
          surfaceTier: "protocol",
          sessionId: input.session.id,
          nativeId: `nat_${input.session.id}`,
          location: "storm",
          activity: "idle",
        };
      },
      async send(handle, input, sink) {
        sends += 1;
        await input.beforeWrite();
        queueMicrotask(() => sink({ type: "ended", status: "completed", output: input.body, nativeId: handle.nativeId }));
        return { accepted: true, nativeId: handle.nativeId };
      },
    });

    const pipeline = new RoutingPipeline({ store, registry, localNodeId: "chaos-node" });
    const sess = store.upsertSession({
      authorityNode: "chaos-node",
      harness: "storm",
      nativeId: "storm-1",
      projectDir: "/tmp/storm",
    });

    const calls = Array.from({ length: 20 }, (_, i) =>
      pipeline.dispatch({
        target: { kind: "session", id: sess.id },
        body: i % 4 === 0 ? "legit-body" : `tampered-${i}`,
        senderId: "art",
        requestId: "storm-req-1",
      }),
    );

    const outcomes = await Promise.all(calls);
    expect(sends).toBe(1);
    const okCount = outcomes.filter((o) => o.ok).length;
    const mismatchCount = outcomes.filter((o) => !o.ok && o.error.code === "invalid_request").length;
    expect(okCount).toBe(5); // indices 0, 4, 8, 12, 16 share "legit-body"
    expect(mismatchCount).toBe(15);
    store.close();
  });

  test("Chaos-3: crashed harness is evicted from pool and next dispatch cleanly respawns", async () => {
    FlakyCrashAdapter.opens = 0;
    FlakyCrashAdapter.crashOnFirstSend = true;

    const store = new ScoutStore();
    const registry = new Registry();
    const transport = new AgentSessionTransport({
      id: "flaky-proto",
      harness: "flaky",
      capabilities: {
        canResume: true,
        canSpawn: true,
        canFork: false,
        canSteer: false,
        canQueue: false,
        canDraft: false,
        canAnswer: false,
        canInterrupt: true,
        canClose: true,
      },
      factory: (cfg) => new FlakyCrashAdapter(cfg),
      buildAdapterConfig: (inp) => ({ sessionId: inp.session.id, cwd: inp.session.projectDir }),
    });
    registry.registerProvider({
      harness: "flaky",
      async identify(s) {
        return {
          harness: "flaky",
          confidence: "explicit",
          nativeId: s.nativeId,
          nativeHome: null,
          resumable: Boolean(s.nativeId),
          livePids: [],
          externalLivePids: [],
        };
      },
    });
    registry.registerAdapter(transport);

    const pipeline = new RoutingPipeline({ store, registry, localNodeId: "chaos-node" });
    const r1 = await pipeline.dispatch({
      target: { kind: "project", dir: "/tmp/flaky", harness: "flaky" },
      body: "turn-1-crash",
      senderId: "art",
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const f1 = await pipeline.waitForFlight(r1.flight.id, 2_000);
    expect(f1?.state).toBe("failed");

    // Next dispatch MUST respawn cleanly (opens === 2) and succeed!
    const r2 = await pipeline.dispatch({
      target: { kind: "session", id: r1.session.id },
      body: "turn-2-recover",
      senderId: "art",
    });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      const f2 = await pipeline.waitForFlight(r2.flight.id, 2_000);
      expect(f2?.state).toBe("completed");
      expect(f2?.output).toBe("ok:turn-2-recover");
    }
    expect(FlakyCrashAdapter.opens).toBe(2);
    await registry.shutdown();
    store.close();
  });

  test("Chaos-4: unsigned mesh flood NEVER evicts valid nonces; hostile HTTP body >1MiB and CSRF rejected across all routes", async () => {
    const idA = generateMeshIdentity("alpha");
    const guard = new NonceReplayGuard(Date.now());
    const lookup = (nodeId: string, keyId: string) =>
      nodeId === "alpha" && keyId === idA.keyId ? { publicKey: idA.publicKey, trusted: true } : null;

    // 1. Valid signed request accepted once.
    const validHeaders = new Headers(
      signMeshRequest({
        identity: idA,
        destinationNodeId: "beta",
        method: "POST",
        path: "/v2/mesh/dispatch",
        body: "{\"hi\":1}",
      }),
    );
    expect(
      verifyMeshRequest({
        headers: validHeaders,
        expectedDestinationNodeId: "beta",
        method: "POST",
        path: "/v2/mesh/dispatch",
        query: "",
        body: "{\"hi\":1}",
        lookupPeerKey: lookup,
        replayGuard: guard,
      }).ok,
    ).toBe(true);

    // 2. Flood 12,000 forged unsigned requests trying to evict the valid nonce from the 10k-capped map.
    for (let i = 0; i < 12_000; i++) {
      const forged = new Headers({
        "x-scout-node-id": "alpha",
        "x-scout-dest-node-id": "beta",
        "x-scout-key-id": idA.keyId,
        "x-scout-timestamp": String(Date.now()),
        "x-scout-nonce": `forged-${i}`,
        "x-scout-signature": "AAAA_INVALID_SIG",
      });
      const res = verifyMeshRequest({
        headers: forged,
        expectedDestinationNodeId: "beta",
        method: "POST",
        path: "/v2/mesh/dispatch",
        query: "",
        body: "{}",
        lookupPeerKey: lookup,
        replayGuard: guard,
      });
      expect(res.ok).toBe(false);
    }

    // 3. Replaying the original valid packet MUST STILL be rejected (nonce was NEVER evicted by forged traffic!).
    const replay = verifyMeshRequest({
      headers: validHeaders,
      expectedDestinationNodeId: "beta",
      method: "POST",
      path: "/v2/mesh/dispatch",
      query: "",
      body: "{\"hi\":1}",
      lookupPeerKey: lookup,
      replayGuard: guard,
    });
    expect(replay.ok).toBe(false);
    expect(replay.reason).toBe("mesh_nonce_replayed");

    // 4. Oversized >1MiB HTTP payload and foreign Origin rejected across core AND compat shim routes.
    const store = new ScoutStore();
    const pipeline = new RoutingPipeline({ store, registry: new Registry(), localNodeId: "chaos-http" });
    const server = await startServer({
      pipeline,
      port: 0,
      extraHandlers: [createCompatShimHandler(pipeline)],
    });
    try {
      const huge = "x".repeat(1024 * 1024 + 64);
      const resHuge = await fetch(`${server.url}/v2/dispatch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: huge,
      });
      expect(resHuge.status).toBe(413);

      for (const route of ["/v2/dispatch", "/v1/deliver", "/api/sessions/reply"]) {
        const resCsrf = await fetch(`${server.url}${route}`, {
          method: "POST",
          headers: { origin: "https://attacker.example", "content-type": "application/json" },
          body: "{}",
        });
        expect(resCsrf.status).toBe(403);
      }
    } finally {
      await server.stop();
      store.close();
    }
  });
});
