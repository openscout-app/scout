#!/usr/bin/env bun
// Pure non-LLM benchmark: measures EVERYTHING outside the LLM network call.
// Compares Scout v1 (live CLI/broker read-only probes) vs Scout Runtime v2 (direct, HTTP, Ed25519 mesh, Echo adapter).
// Zero paid tokens, zero LLM variance.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BaseAdapter, type AdapterConfig, type Prompt } from "../packages/agent-sessions/src/index.js";
import {
  Registry,
  RoutingPipeline,
  ScoutClient,
  ScoutStore,
  startServer,
  type HarnessIdentity,
  type HarnessProvider,
  type RuntimePlugin,
  type Session,
} from "../packages/core/src/index.js";
import { generateMeshIdentity, MeshForwarder, meshPlugin, startMeshServer } from "../packages/mesh/src/index.js";
import { AgentSessionTransport, createScoutRuntime } from "../packages/adapters/src/index.js";

/** Zero-delay in-memory adapter so every microsecond measured is 100% Scout overhead (zero fake typing sleep!). */
class ZeroDelayAdapter extends BaseAdapter {
  readonly type = "zero-delay";
  constructor(config: AdapterConfig) {
    super(config);
  }
  async start(): Promise<void> {
    this.session.providerMeta = { claudeSessionId: `nat_${this.session.id.slice(0, 8)}` };
    this.setStatus("active");
  }
  send(prompt: Prompt): void {
    const turnId = `t_${prompt.clientMessageId ?? "1"}`;
    this.emit("event", {
      event: "turn:start",
      sessionId: this.session.id,
      turn: { id: turnId, sessionId: this.session.id, status: "streaming", startedAt: Date.now() },
    });
    this.emit("event", {
      event: "block:delta",
      sessionId: this.session.id,
      turnId,
      blockId: "b1",
      text: "ok",
    });
    this.emit("event", {
      event: "turn:end",
      sessionId: this.session.id,
      turnId,
      status: "completed",
    });
  }
  interrupt(): void {}
  async shutdown(): Promise<void> {
    this.setStatus("closed");
  }
}

function echoPlugin(): RuntimePlugin {
  const transport = new AgentSessionTransport({
    id: "zero-proto",
    harness: "echo",
    priority: 10,
    capabilities: {
      canResume: true,
      canSpawn: true,
      canFork: true,
      canSteer: false,
      canQueue: false,
      canDraft: false,
      canAnswer: false,
      canInterrupt: true,
      canClose: true,
    },
    factory: (cfg) => new ZeroDelayAdapter(cfg),
    buildAdapterConfig(input) {
      return {
        sessionId: input.session.id,
        name: input.session.id,
        cwd: input.session.projectDir,
      };
    },
  });
  const provider: HarnessProvider = {
    harness: "echo",
    async identify(session: Session): Promise<HarnessIdentity | null> {
      if (session.harness && session.harness !== "echo") return null;
      return {
        harness: "echo",
        confidence: "explicit",
        nativeId: session.nativeId,
        nativeHome: null,
        resumable: Boolean(session.nativeId),
        livePids: [],
        externalLivePids: [],
      };
    },
  };
  return {
    id: "bench.echo",
    register(reg) {
      reg.registerProvider(provider);
      reg.registerAdapter(transport);
    },
    async shutdown() {
      await transport.shutdown();
    },
  };
}

function stats(samples: readonly number[]): { p50: string; p95: string; min: string; max: string; p95Ms: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
  const fmt = (ms: number) => (ms < 1 ? `${(ms * 1000).toFixed(0)}µs` : `${ms.toFixed(2)}ms`);
  const p95Ms = pct(0.95);
  return {
    p50: fmt(pct(0.5)),
    p95: fmt(p95Ms),
    min: fmt(sorted[0] ?? 0),
    max: fmt(sorted[sorted.length - 1] ?? 0),
    p95Ms,
  };
}

async function bench(name: string, n: number, fn: (i: number) => Promise<void>): Promise<{ name: string; n: number; s: ReturnType<typeof stats> }> {
  // Warmup
  await fn(-1);
  const samples: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    await fn(i);
    samples.push(performance.now() - t0);
  }
  return { name, n, s: stats(samples) };
}

const workDir = mkdtempSync(join(tmpdir(), "scout-bench-nonllm-"));
const dbPath = join(workDir, "scout-v2.sqlite");

const runtime = createScoutRuntime({
  localNodeId: "bench-a",
  storePath: dbPath,
  extraPlugins: [echoPlugin()],
});
const server = await startServer({ pipeline: runtime.pipeline, port: 0 });
const client = new ScoutClient({ baseUrl: server.url });

// Setup Mesh Node Beta for pure non-LLM Ed25519 cross-host hop benchmark.
const idA = generateMeshIdentity("bench-a");
const idB = generateMeshIdentity("bench-b");
const storeB = new ScoutStore();
const regB = new Registry();
regB.use(echoPlugin());
const pipeB = new RoutingPipeline({ store: storeB, registry: regB, localNodeId: "bench-b" });
const sessB = storeB.upsertSession({
  id: "sess_bench_b",
  authorityNode: "bench-b",
  harness: "echo",
  nativeId: "echo_b_1",
  projectDir: workDir,
});
storeB.upsertPeer({ nodeId: "bench-a", label: "bench-a", baseUrl: "http://127.0.0.1:1", keyId: idA.keyId, publicKey: idA.publicKey, trustState: "trusted" });
const meshServerB = startMeshServer({ pipeline: pipeB, identity: idB, port: 0 });

const storeA = new ScoutStore();
const regA = new Registry();
regA.use(meshPlugin(storeA));
const pipeA = new RoutingPipeline({
  store: storeA,
  registry: regA,
  localNodeId: "bench-a",
  forwarder: new MeshForwarder({ identity: idA }),
});
storeA.upsertPeer({ nodeId: "bench-b", label: "bench-b", baseUrl: meshServerB.url, keyId: idB.keyId, publicKey: idB.publicKey, trustState: "trusted" });

const results: Array<{ name: string; n: number; s: ReturnType<typeof stats> }> = [];

try {
  // 1. v2 direct in-process: cold spawn + warm reuse + idempotent replay + read-only inspect + missing UUID refusal
  let warmSessionId = "";
  const seed = await runtime.pipeline.dispatch({
    target: { kind: "project", dir: workDir, harness: "echo" },
    body: "seed",
    senderId: "bench",
  });
  if (seed.ok) {
    warmSessionId = seed.session.id;
    await runtime.pipeline.waitForFlight(seed.flight.id, 2_000);
  }

  results.push(
    await bench("v2 direct: warm dispatch + complete (0ms LLM)", 100, async (i) => {
      const r = await runtime.pipeline.dispatch({
        target: { kind: "session", id: warmSessionId },
        body: `msg-${i}`,
        senderId: "bench",
        requestId: `warm-${i}-${Date.now()}`,
      });
      if (r.ok) await runtime.pipeline.waitForFlight(r.flight.id, 2_000);
    }),
  );

  results.push(
    await bench("v2 direct: cold spawn + complete + close", 50, async (i) => {
      const r = await runtime.pipeline.dispatch({
        target: { kind: "project", dir: workDir, harness: "echo" },
        body: `cold-${i}`,
        senderId: "bench",
      });
      if (r.ok) {
        await runtime.pipeline.waitForFlight(r.flight.id, 2_000);
        await runtime.pipeline.control({ target: { kind: "session", id: r.session.id }, action: "close", senderId: "bench" });
      }
    }),
  );

  results.push(
    await bench("v2 direct: idempotent replay (cached flight)", 100, async () => {
      await runtime.pipeline.dispatch({
        target: { kind: "session", id: warmSessionId },
        body: "idem-fixed",
        senderId: "bench",
        requestId: "idem-fixed-key",
      });
    }),
  );

  results.push(
    await bench("v2 direct: missing UUID refusal (disk + store)", 30, async (i) => {
      await runtime.pipeline.dispatch({
        target: { kind: "native", id: `00000000-0000-4000-8000-${String(i + 1000).padStart(12, "0")}` },
        body: "ping",
        senderId: "bench",
      });
    }),
  );

  results.push(
    await bench("v2 direct: read-only inspect (warm session)", 100, async () => {
      await runtime.pipeline.inspect({ kind: "session", id: warmSessionId });
    }),
  );

  // 2. v2 HTTP control plane
  results.push(
    await bench("v2 HTTP: GET /v2/health (SQL COUNT)", 100, async () => {
      await client.health();
    }),
  );

  results.push(
    await bench("v2 HTTP: GET /v2/changes?since=0", 100, async () => {
      await client.listChanges(0, 50);
    }),
  );

  results.push(
    await bench("v2 HTTP: POST /v2/dispatch + wait (0ms LLM)", 50, async (i) => {
      const r = await client.dispatch({
        target: { kind: "session", id: warmSessionId },
        body: `http-${i}`,
        senderId: "bench",
        requestId: `http-${i}-${Date.now()}`,
      });
      if (r.ok) await client.waitForFlight(r.flight.id, 2_000);
    }),
  );

  // 3. v2 Cross-host Mesh (Ed25519 sign + HTTP hop + verify + 0ms adapter + remote wait)
  results.push(
    await bench("v2 Mesh: Ed25519 sign + hop + remote wait", 50, async (i) => {
      const r = await pipeA.dispatch({
        target: { kind: "session", id: `${sessB.id}@bench-b` },
        body: `mesh-${i}`,
        senderId: "art",
        requestId: `mesh-${i}-${Date.now()}`,
      });
      if (r.ok) await pipeA.waitForFlight(r.flight.id, 2_000);
    }),
  );

  // 4. v1 Legacy live broker (:43110) read-only HTTP & CLI comparisons
  const v1Reachable = await fetch("http://127.0.0.1:43110/health")
    .then((r) => r.ok)
    .catch(() => false);

  let v1SnapshotBytes = 0;
  let v2ChangesBytes = 0;
  v2ChangesBytes = Buffer.byteLength(JSON.stringify(await client.listChanges(0, 50)));

  if (v1Reachable) {
    results.push(
      await bench("v1 HTTP: GET :43110/health", 50, async () => {
        await fetch("http://127.0.0.1:43110/health").then((r) => r.text());
      }),
    );

    results.push(
      await bench("v1 HTTP: GET :43110/v1/snapshot (full state)", 5, async () => {
        const res = await fetch("http://127.0.0.1:43110/v1/snapshot");
        if (res.ok) {
          v1SnapshotBytes = Buffer.byteLength(await res.text());
        } else {
          const r2 = await fetch("http://127.0.0.1:43110/v1/messages?limit=50");
          v1SnapshotBytes = Buffer.byteLength(await r2.text());
        }
      }),
    );
  }

  results.push(
    await bench("v1 CLI: `scout --version` process startup", 5, async () => {
      const p = Bun.spawn(["scout", "--version"], { stdout: "ignore", stderr: "ignore" });
      await p.exited;
    }),
  );

  results.push(
    await bench("v2 CLI: `bun -e` import @openscout/core+adapters", 5, async () => {
      const p = Bun.spawn(
        ["bun", "-e", 'import { createScoutRuntime } from "./packages/adapters/src/index.ts"; console.log(typeof createScoutRuntime);'],
        { stdout: "ignore", stderr: "ignore" },
      );
      await p.exited;
    }),
  );

  // Print results table
  console.log("\n=== Pure Non-LLM Overhead Benchmark (Zero LLM Calls) ===\n");
  console.log(`${"Operation".padEnd(48)} | ${"N".padStart(4)} | ${"p50".padStart(9)} | ${"p95".padStart(9)} | ${"min".padStart(9)} | ${"max".padStart(9)}`);
  console.log("-".repeat(102));
  for (const r of results) {
    console.log(
      `${r.name.padEnd(48)} | ${String(r.n).padStart(4)} | ${r.s.p50.padStart(9)} | ${r.s.p95.padStart(9)} | ${r.s.min.padStart(9)} | ${r.s.max.padStart(9)}`,
    );
  }

  // Footprint comparison (RSS + SQLite DB size)
  const v2DbBytes = statSync(dbPath).size;
  const v1Dir = join(homedir(), ".openscout", "state", "control-plane");
  const v1DbFiles = [
    "control-plane.sqlite",
    "spine.sqlite",
    "web-spine-mirror.sqlite",
    "feed.sqlite",
    "web-state.sqlite",
  ];
  let v1TotalBytes = 0;
  for (const f of v1DbFiles) {
    try {
      v1TotalBytes += statSync(join(v1Dir, f)).size;
    } catch {}
  }
  const v1DbMb = v1TotalBytes > 0 ? `${(v1TotalBytes / (1024 * 1024)).toFixed(1)} MB across ${v1DbFiles.length} DBs` : "n/a";
  const rssMb = (process.memoryUsage.rss() / (1024 * 1024)).toFixed(1);
  let v1RssMb = "n/a";
  try {
    const pid = execFileSync("lsof", ["-tiTCP:43110", "-sTCP:LISTEN"], { encoding: "utf8" }).trim().split("\n")[0];
    if (pid) {
      const kb = Number.parseInt(execFileSync("ps", ["-o", "rss=", "-p", pid], { encoding: "utf8" }).trim(), 10);
      if (Number.isFinite(kb)) v1RssMb = `${(kb / 1024).toFixed(1)} MB (pid ${pid})`;
    }
  } catch {}
  console.log("\n=== Footprint & Payload (100% Things We Control) ===");
  console.log(`  v1 live broker (:43110) RSS:                     ${v1RssMb}`);
  console.log(`  v2 runtime RSS (core+mesh+adapters+HTTP+SQLite): ${rssMb} MB`);
  console.log(`  v1 live control-plane.sqlite size:               ${v1DbMb}`);
  console.log(`  v2 SQLite DB size (after benchmark):             ${(v2DbBytes / 1024).toFixed(1)} KB`);
  if (v1SnapshotBytes > 0) {
    console.log(`  v1 GET /v1/snapshot payload size:                ${(v1SnapshotBytes / 1024).toFixed(1)} KB`);
  }
  console.log(`  v2 GET /v2/changes?since=0 payload size:         ${(v2ChangesBytes / 1024).toFixed(1)} KB`);

  // Tier 3 Performance Regression Gate (--gate): fail build if pure non-LLM overhead regresses!
  if (process.argv.includes("--gate")) {
    const budgets: ReadonlyArray<{ readonly match: string; readonly maxP95Ms: number }> = [
      { match: "v2 direct: warm dispatch", maxP95Ms: 15 },
      { match: "v2 direct: idempotent replay", maxP95Ms: 2 },
      { match: "v2 direct: missing UUID refusal", maxP95Ms: 15 },
      { match: "v2 direct: read-only inspect", maxP95Ms: 3 },
      { match: "v2 HTTP: GET /v2/health", maxP95Ms: 5 },
      { match: "v2 HTTP: GET /v2/changes", maxP95Ms: 5 },
      { match: "v2 HTTP: POST /v2/dispatch", maxP95Ms: 15 },
      { match: "v2 Mesh: Ed25519 sign", maxP95Ms: 10 },
    ];
    const failures: string[] = [];
    for (const b of budgets) {
      const found = results.find((r) => r.name.startsWith(b.match));
      if (!found) {
        failures.push(`missing benchmark "${b.match}"`);
      } else if (found.s.p95Ms > b.maxP95Ms) {
        failures.push(`${found.name}: p95 ${found.s.p95} exceeded budget ${b.maxP95Ms}ms`);
      }
    }
    const rssNum = process.memoryUsage.rss() / (1024 * 1024);
    if (rssNum > 120) {
      failures.push(`v2 RSS ${rssNum.toFixed(1)}MB exceeded budget 120MB`);
    }
    if (failures.length > 0) {
      console.error("\nTier 3 perf gate FAILED:");
      for (const f of failures) console.error(`  - ${f}`);
      process.exitCode = 1;
    } else {
      console.log("\nTier 3 perf gate PASSED (all pure non-LLM p95 latency & RSS budgets met).");
    }
  }
} finally {
  await server.stop();
  await meshServerB.stop();
  await runtime.shutdown();
  storeA.close();
  storeB.close();
  rmSync(workDir, { recursive: true, force: true });
}
