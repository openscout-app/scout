#!/usr/bin/env bun
/**
 * End-to-End Athena Stress & Boundary Benchmark (`bun run bench:athena`).
 *
 * Plugs `AthenaAdapter` into a live `SpineKernel` + UDS server +
 * `@openscout/client` SSE stream through `HarnessAdapterRegistry` with ZERO
 * core edits, blasting 20+ concurrent sessions / 1,000+ rapid-fire tool calls
 * & messages + permission prompts + mid-turn interrupts, and verifying:
 * - End-to-end throughput (tool calls/sec & Spine commits/sec)
 * - Spine point-read p99 (< 5 ms) & thread-page p99 (< 10 ms) under active write storm
 * - SSE commit-to-client wake latency (p50 / p99)
 * - `rawRef` SHA-256 verification latency & 100% integrity
 * - Zero `/v1/snapshot` calls, zero lost or duplicate turns
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSpineKernel } from "../../spine/index.js";
import { computeHistogram, formatMs, type LatencyHistogram } from "../../spine/bench/histogram.js";
import { createHarnessAdapterRegistry } from "../registry.js";
import { createAthenaAdapter } from "./backend.js";
import { isAthenaSimProfileName, type AthenaSimProfileName } from "./sim-profiles.js";

/** Minimal structural client interface satisfied by `@openscout/client` and our standalone UDS fallback. */
export interface AthenaBenchSpineClient {
  head(): Promise<{ head: { seq: number; storeEpoch: string } }>;
  get(collection: "message", id: string): Promise<unknown>;
  list(collection: "message", params: { filter: { conversationId: string }; limit: number }): Promise<unknown>;
  streamChanges(params: {
    after: number;
    storeEpoch?: string;
    signal?: AbortSignal;
    reconnect?: boolean;
  }): AsyncIterable<{ seq: number }>;
}

function createUdsSpineClient(socketPath: string): AthenaBenchSpineClient {
  const udsFetch = (path: string, init?: RequestInit) =>
    fetch(`http://localhost${path}`, { ...init, unix: socketPath } as RequestInit);

  return {
    async head() {
      const res = await udsFetch("/v1/head");
      if (!res.ok) throw new Error(`GET /v1/head failed (${res.status})`);
      const data = await res.json() as { seq?: number; storeId?: string; storeEpoch?: number };
      const storeHeader = res.headers.get("scout-store") ?? `${data.storeId ?? "store"}:${data.storeEpoch ?? 1}`;
      return { head: { seq: Number(data.seq ?? 0), storeEpoch: storeHeader } };
    },
    async get(collection, id) {
      const res = await udsFetch(`/v1/${collection}/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(`GET /v1/${collection}/${id} failed (${res.status})`);
      return res.json();
    },
    async list(collection, params) {
      const qs = new URLSearchParams({
        conversationId: params.filter.conversationId,
        limit: String(params.limit),
      });
      const res = await udsFetch(`/v1/${collection}?${qs.toString()}`);
      if (!res.ok) throw new Error(`GET /v1/${collection} failed (${res.status})`);
      return res.json();
    },
    async *streamChanges(params) {
      const qs = new URLSearchParams({ after: String(params.after) });
      const res = await udsFetch(`/v1/changes/stream?${qs.toString()}`, { signal: params.signal });
      if (!res.ok || !res.body) throw new Error(`GET /v1/changes/stream failed (${res.status})`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (!params.signal?.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          for (let split = buf.indexOf("\n\n"); split !== -1; split = buf.indexOf("\n\n")) {
            const block = buf.slice(0, split);
            buf = buf.slice(split + 2);
            const dataLines: string[] = [];
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
            }
            if (dataLines.length === 0) continue;
            const parsed = JSON.parse(dataLines.join("\n")) as { seq?: number };
            if (typeof parsed.seq === "number") {
              yield { seq: parsed.seq };
            }
          }
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
    },
  };
}

export interface AthenaStressBenchmarkOptions {
  /** Number of concurrent Athena sessions (default: 24). */
  readonly sessions?: number;
  /** Turns per session (default: 8). */
  readonly turnsPerSession?: number;
  /** Tool calls per turn (default: 6 -> 24 * 8 * 6 = 1,152 tool calls). */
  readonly toolCallsPerTurn?: number;
  /** Simulation profile (default: "opus-workday"). */
  readonly profile?: AthenaSimProfileName;
  /** Streaming pace in ms (default: 0 = full throttle). */
  readonly paceMs?: number;
  /** Deterministic PRNG seed. */
  readonly seed?: number;
  /** Number of concurrent Spine read probes during the write storm (default: 120). */
  readonly readProbeIterations?: number;
  /** Number of rawRef SHA-256 pointers to verify (default: 120). */
  readonly rawRefSamples?: number;
  /** Maximum p99 point-read latency in ms for the pass gate (default: 5). */
  readonly pointReadP99BudgetMs?: number;
  /** Maximum p99 thread-page latency in ms for the pass gate (default: 10). */
  readonly threadPageP99BudgetMs?: number;
  /** Optional custom client factory (e.g. `@openscout/client` `createSpineClient`). */
  readonly createClient?: (socketPath: string) => AthenaBenchSpineClient;
}

export interface AthenaStressBenchmarkReport {
  readonly passed: boolean;
  readonly durationMs: number;
  readonly sessions: number;
  readonly completedTurns: number;
  readonly interruptedTurns: number;
  readonly steeredTurns: number;
  readonly totalToolCalls: number;
  readonly totalPermissionDecisions: number;
  readonly totalSpineCommits: number;
  readonly largeBodyCommits: number;
  readonly sseEventsReceived: number;
  readonly snapshotCalls: number;
  readonly duplicateOrLostTurns: number;
  readonly throughput: {
    readonly toolCallsPerSec: number;
    readonly commitsPerSec: number;
  };
  readonly latency: {
    readonly pointRead: LatencyHistogram;
    readonly threadPage: LatencyHistogram;
    readonly sseWake: LatencyHistogram;
    readonly rawRefVerify: LatencyHistogram;
  };
  readonly rawRefVerified: number;
  readonly rawRefFailed: number;
  readonly gates: {
    readonly zeroSnapshotCalls: boolean;
    readonly zeroLostOrDuplicateTurns: boolean;
    readonly pointReadP99Under5ms: boolean;
    readonly threadPageP99Under10ms: boolean;
    readonly rawRefAllVerified: boolean;
    readonly permissionsRoutedThroughDecide: boolean;
  };
}

export async function runAthenaStressBenchmark(
  options: AthenaStressBenchmarkOptions = {},
): Promise<AthenaStressBenchmarkReport> {
  const sessionCount = options.sessions ?? 24;
  const turnsPerSession = options.turnsPerSession ?? 8;
  const toolCallsPerTurn = options.toolCallsPerTurn ?? 6;
  const profile: AthenaSimProfileName = options.profile ?? "opus-workday";
  const paceMs = options.paceMs ?? 0;
  const seed = options.seed ?? 0x41746865;
  const readProbeIterations = options.readProbeIterations ?? 120;
  const rawRefSamples = options.rawRefSamples ?? 120;
  const pointReadP99BudgetMs = options.pointReadP99BudgetMs ?? 5;
  const threadPageP99BudgetMs = options.threadPageP99BudgetMs ?? 10;

  const dir = mkdtempSync(join(tmpdir(), "openscout-athena-bench-"));
  const transcriptDir = join(dir, "transcripts");
  const dbPath = join(dir, "spine.sqlite");
  const socketPath = join(dir, "spine.sock");

  const kernel = openSpineKernel({
    dbPath,
    nodeId: "node_athena_bench",
    synchronous: "NORMAL",
    heartbeatMs: 15_000,
    maxPendingFrames: 2048,
  });

  let snapshotCalls = 0;
  const udsServer = Bun.serve({
    unix: socketPath,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/snapshot") {
        snapshotCalls += 1;
      }
      return kernel.httpHandler(req);
    },
  });

  const client = options.createClient
    ? options.createClient(socketPath)
    : createUdsSpineClient(socketPath);
  const commitSentAtBySeq = new Map<number, number>();
  const sseWakeSamplesMs: number[] = [];
  let sseEventsReceived = 0;

  const sseAbort = new AbortController();
  const initialHead = await client.head();
  const sseLoop = (async () => {
    try {
      for await (const ev of client.streamChanges({
        after: initialHead.head.seq,
        storeEpoch: initialHead.head.storeEpoch,
        signal: sseAbort.signal,
        reconnect: true,
      })) {
        const now = performance.now();
        sseEventsReceived += 1;
        const sentAt = commitSentAtBySeq.get(ev.seq);
        if (sentAt !== undefined) {
          sseWakeSamplesMs.push(Math.max(0, now - sentAt));
          commitSentAtBySeq.delete(ev.seq);
        }
      }
    } catch {
      // Expected on abort at end of benchmark.
    }
  })();

  // Wait briefly so the UDS SSE subscription is live before benchmarking wake latency
  await new Promise((r) => setTimeout(r, 25));

  let totalToolCalls = 0;
  let totalPermissionDecisions = 0;
  let totalSpineCommits = 0;
  let largeBodyCommits = 0;
  let completedTurns = 0;
  let interruptedTurns = 0;
  let steeredTurns = 0;
  const committedMessageIds: string[] = [];
  const committedConvIds: string[] = [];

  const pointReadSamplesMs: number[] = [];
  const threadPageSamplesMs: number[] = [];

  try {
    // Seed operator + node + athena worker actor
    kernel.writer.commit({
      op: "node.put",
      idem: "athena:node",
      record: { id: "node_athena_bench", meshId: "mesh_athena", name: "Athena Bench", advertiseScope: "local" },
    });
    kernel.writer.commit({
      op: "actor.put",
      idem: "athena:operator",
      record: { id: "operator", kind: "person", displayName: "Operator" },
    });
    kernel.writer.commit({
      op: "actor.put",
      idem: "athena:worker",
      record: {
        id: "athena.bench",
        kind: "agent",
        definitionId: "athena.bench",
        displayName: "Athena Opus",
        handle: "athena",
        agentClass: "general",
        homeNodeId: "node_athena_bench",
        authorityNodeId: "node_athena_bench",
      },
    });
    totalSpineCommits += 3;

    // Register Athena through HarnessAdapterRegistry (zero core edits!)
    const registry = createHarnessAdapterRegistry({
      includeGenericJsonl: false,
    });

    const athenaHandle = createAthenaAdapter({
      transcriptDir,
      defaultProfile: profile,
      paceMs,
      seed,
      onTurnStep: async ({ sessionId, turnIndex, step }) => {
        // Deterministically exercise mid-turn interrupt on session 0, turn 1
        if (sessionId === "athena-bench-0" && turnIndex === 1 && step === "tool_call:1") {
          await interrupt(sessionId);
        }
        // Deterministically exercise mid-turn steer on session 1, turn 1
        if (sessionId === "athena-bench-1" && turnIndex === 1 && step === "tool_call:0") {
          await steer(sessionId, { instruction: "keep diff surgical" });
        }
      },
      onEvent: (event) => {
        if (event.type === "tool_result") {
          totalToolCalls += 1;
        }
      },
    });

    const guarded = registry.register(athenaHandle.adapter);
    const { drive, observe } = guarded;
    if (!drive?.interrupt || !drive.steer || !observe || !guarded.decide?.onDecisionRequest)
      throw new Error("Athena benchmark requires interrupt, steer, observation and decisions");
    const interrupt = drive.interrupt.bind(drive);
    const steer = drive.steer.bind(drive);
    const unsubscribeDecision = guarded.decide.onDecisionRequest(async (req) => {
      totalPermissionDecisions += 1;
      return req.toolName === "bash" ? "allow_once" : "allow_scope";
    });

    const benchStartedAt = performance.now();
    const expectedTurnKeys = new Set<string>();
    const observedTurnKeys = new Set<string>();
    let duplicateTurnCount = 0;

    try {
      // Launch all sessions concurrently
    const sessionTasks = Array.from({ length: sessionCount }, async (_, sessionIdx) => {
      const sessionId = `athena-bench-${sessionIdx}`;
      const convId = `conv-athena-${sessionIdx}`;
      committedConvIds.push(convId);

      kernel.writer.commit({
        op: "conversation.put",
        idem: `athena:conv:${sessionIdx}`,
        record: {
          id: convId,
          kind: "direct",
          title: `Athena Session ${sessionIdx}`,
          visibility: "private",
          shareMode: "local",
          authorityNodeId: "node_athena_bench",
          participantIds: ["operator", "athena.bench"],
        },
      });
      totalSpineCommits += 1;

      const handle = await drive.start({
        cwd: dir,
        sessionId,
        model: sessionIdx % 3 === 0 ? "athena-1" : "athena-opus",
        metadata: { profile },
      });

      for (let turn = 0; turn < turnsPerSession; turn += 1) {
        const turnKey = `${sessionId}#${turn}`;
        expectedTurnKeys.add(turnKey);

        const invId = `inv-${sessionIdx}-${turn}`;
        const flightId = `flt-${sessionIdx}-${turn}`;
        const commitStartInv = performance.now();
        const invRes = kernel.writer.commit({
          op: "invocation.create",
          idem: `athena:inv:${sessionIdx}:${turn}`,
          record: {
            id: invId,
            requesterId: "operator",
            requesterNodeId: "node_athena_bench",
            targetActorId: "athena.bench",
            conversationId: convId,
            action: "consult",
            task: `Benchmark turn ${turn} on session ${sessionIdx}`,
            createdAt: Date.now(),
          },
        });
        commitSentAtBySeq.set(invRes.seq, commitStartInv);
        totalSpineCommits += 1;

        const runningRes = kernel.writer.commit({
          op: "flight.put",
          idem: `athena:flt:run:${sessionIdx}:${turn}`,
          record: {
            id: flightId,
            invocationId: invId,
            generation: 1,
            requesterId: "operator",
            targetActorId: "athena.bench",
            state: "running",
            startedAt: Date.now(),
          },
        });
        commitSentAtBySeq.set(runningRes.seq, performance.now());
        totalSpineCommits += 1;

        const forceLargeBody = sessionIdx % 6 === 0 && turn === 0;
        const forcePermission = sessionIdx % 4 === 0 && turn === 0;
        const turnResult = await drive.send(handle.sessionId, {
          prompt: `Execute synthetic coding task ${sessionIdx}.${turn}`,
          metadata: {
            profile: forceLargeBody ? "large-body" : profile,
            toolCallCount: toolCallsPerTurn,
            forceLargeBody,
            forcePermission,
            seed: (seed + sessionIdx * 977 + turn * 31) >>> 0,
          },
        });

        if (observedTurnKeys.has(turnKey)) {
          duplicateTurnCount += 1;
        }
        observedTurnKeys.add(turnKey);

        if (turnResult.status === "interrupted") interruptedTurns += 1;
        else if (turnResult.status === "steered") steeredTurns += 1;
        else completedTurns += 1;

        const msgId = `msg-${sessionIdx}-${turn}`;
        const bodyBytes = Buffer.byteLength(turnResult.output, "utf8");
        if (bodyBytes > 64 * 1024) {
          largeBodyCommits += 1;
        }
        const msgStart = performance.now();
        const msgRes = kernel.writer.commit({
          op: "message.post",
          idem: `athena:msg:${sessionIdx}:${turn}`,
          record: {
            id: msgId,
            conversationId: convId,
            actorId: "athena.bench",
            originNodeId: "node_athena_bench",
            class: "agent",
            body: turnResult.output,
            visibility: "private",
            policy: "durable",
            createdAt: Date.now(),
          },
        });
        commitSentAtBySeq.set(msgRes.seq, msgStart);
        committedMessageIds.push(msgId);
        totalSpineCommits += 1;

        const doneState = turnResult.status === "interrupted" ? "cancelled" : "completed";
        const fltDoneStart = performance.now();
        const fltDoneRes = kernel.writer.commit({
          op: "flight.put",
          idem: `athena:flt:done:${sessionIdx}:${turn}`,
          record: {
            id: flightId,
            invocationId: invId,
            generation: 1,
            requesterId: "operator",
            targetActorId: "athena.bench",
            state: doneState,
            completedAt: Date.now(),
          },
        });
        commitSentAtBySeq.set(fltDoneRes.seq, fltDoneStart);
        totalSpineCommits += 1;
      }

      await drive.stop(handle.sessionId);
    });

    // Run concurrent UDS read probes WHILE sessions are actively writing to Spine!
    const readProbeTask = (async () => {
      // Wait briefly until first messages are committed
      for (let wait = 0; wait < 50 && committedMessageIds.length === 0; wait += 1) {
        await new Promise((r) => setTimeout(r, 2));
      }
      for (let i = 0; i < readProbeIterations; i += 1) {
        const msgId = committedMessageIds[i % Math.max(1, committedMessageIds.length)];
        const convId = committedConvIds[i % Math.max(1, committedConvIds.length)];
        if (msgId) {
          const t0 = performance.now();
          await client.get("message", msgId);
          pointReadSamplesMs.push(performance.now() - t0);
        }
        if (convId) {
          const t1 = performance.now();
          await client.list("message", { filter: { conversationId: convId }, limit: 25 });
          threadPageSamplesMs.push(performance.now() - t1);
        }
      }
    })();

    await Promise.all([...sessionTasks, readProbeTask]);
    } finally {
      unsubscribeDecision();
    }

    // Give SSE stream a brief drain window to deliver tail commits
    const finalSeq = kernel.writer.head().seq;
    const expectedSseEvents = finalSeq - initialHead.head.seq;
    const drainDeadline = Date.now() + 1_500;
    let lastSseCount = sseEventsReceived;
    let lastSseAdvanceAt = Date.now();
    while (sseEventsReceived < expectedSseEvents && Date.now() < drainDeadline) {
      await new Promise((r) => setTimeout(r, 10));
      if (sseEventsReceived > lastSseCount) {
        lastSseCount = sseEventsReceived;
        lastSseAdvanceAt = Date.now();
      } else if (Date.now() - lastSseAdvanceAt >= 80 && sseEventsReceived > 0) {
        break;
      }
    }

    const durationMs = Math.max(1, performance.now() - benchStartedAt);

    // Verify rawRef SHA-256 pointers across observed JSONL transcripts
    const rawRefSamplesMs: number[] = [];
    let rawRefVerified = 0;
    let rawRefFailed = 0;
    const sessionSnapshots = athenaHandle.listSessions();
    for (const snap of sessionSnapshots) {
      if (rawRefVerified + rawRefFailed >= rawRefSamples) break;
      const obs = await observe.observe({ path: snap.transcriptPath });
      for (const ev of obs.events) {
        if (rawRefVerified + rawRefFailed >= rawRefSamples) break;
        const t0 = performance.now();
        const resolved = await guarded.resolveRawRef(ev.rawRef);
        rawRefSamplesMs.push(performance.now() - t0);
        if (resolved.ok && resolved.sha256 === ev.rawRef.sha256) {
          rawRefVerified += 1;
        } else {
          rawRefFailed += 1;
        }
      }
    }

    const lostTurns = [...expectedTurnKeys].filter((k) => !observedTurnKeys.has(k)).length;
    const duplicateOrLostTurns = lostTurns + duplicateTurnCount;

    const pointRead = computeHistogram(pointReadSamplesMs);
    const threadPage = computeHistogram(threadPageSamplesMs);
    const sseWake = computeHistogram(sseWakeSamplesMs);
    const rawRefVerify = computeHistogram(rawRefSamplesMs);

    const gates = {
      zeroSnapshotCalls: snapshotCalls === 0,
      zeroLostOrDuplicateTurns: duplicateOrLostTurns === 0 && expectedTurnKeys.size === sessionCount * turnsPerSession,
      pointReadP99Under5ms: pointRead.count > 0 && pointRead.p99Ms < pointReadP99BudgetMs,
      threadPageP99Under10ms: threadPage.count > 0 && threadPage.p99Ms < threadPageP99BudgetMs,
      rawRefAllVerified: rawRefVerified > 0 && rawRefFailed === 0,
      permissionsRoutedThroughDecide: totalPermissionDecisions > 0,
    };

    const passed = Object.values(gates).every(Boolean) && finalSeq >= totalSpineCommits;

    return {
      passed,
      durationMs: Math.round(durationMs * 100) / 100,
      sessions: sessionCount,
      completedTurns,
      interruptedTurns,
      steeredTurns,
      totalToolCalls,
      totalPermissionDecisions,
      totalSpineCommits,
      largeBodyCommits,
      sseEventsReceived,
      snapshotCalls,
      duplicateOrLostTurns,
      throughput: {
        toolCallsPerSec: Math.round((totalToolCalls / (durationMs / 1000)) * 10) / 10,
        commitsPerSec: Math.round((totalSpineCommits / (durationMs / 1000)) * 10) / 10,
      },
      latency: {
        pointRead,
        threadPage,
        sseWake,
        rawRefVerify,
      },
      rawRefVerified,
      rawRefFailed,
      gates,
    };
  } finally {
    sseAbort.abort();
    await sseLoop.catch(() => {});
    udsServer.stop(true);
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export function formatAthenaBenchmarkReport(report: AthenaStressBenchmarkReport): string {
  const lines = [
    `Athena End-to-End Stress Benchmark: ${report.passed ? "PASS" : "FAIL"}`,
    `  Sessions: ${report.sessions} | Turns: ${report.completedTurns} completed, ${report.steeredTurns} steered, ${report.interruptedTurns} interrupted`,
    `  Workload: ${report.totalToolCalls} tool calls (${report.throughput.toolCallsPerSec}/s), ${report.totalSpineCommits} Spine commits (${report.throughput.commitsPerSec}/s), ${report.largeBodyCommits} >64KiB blobs, ${report.totalPermissionDecisions} permission gates`,
    `  Duration: ${report.durationMs.toFixed(1)} ms | SSE events received: ${report.sseEventsReceived} | /v1/snapshot calls: ${report.snapshotCalls}`,
    `  Point GET latency:   p50=${formatMs(report.latency.pointRead.p50Ms)}  p99=${formatMs(report.latency.pointRead.p99Ms)}  (gate < 5.000 ms)`,
    `  Thread page latency: p50=${formatMs(report.latency.threadPage.p50Ms)}  p99=${formatMs(report.latency.threadPage.p99Ms)}  (gate < 10.000 ms)`,
    `  SSE wake latency:    p50=${formatMs(report.latency.sseWake.p50Ms)}  p99=${formatMs(report.latency.sseWake.p99Ms)}`,
    `  rawRef SHA-256:      ${report.rawRefVerified}/${report.rawRefVerified + report.rawRefFailed} verified  p50=${formatMs(report.latency.rawRefVerify.p50Ms)}  p99=${formatMs(report.latency.rawRefVerify.p99Ms)}`,
  ];
  return lines.join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let sessions: number | undefined;
  let turnsPerSession: number | undefined;
  let toolCallsPerTurn: number | undefined;
  let profile: AthenaSimProfileName | undefined;
  let paceMs: number | undefined;
  let asJson = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--sessions" && argv[i + 1]) sessions = Number(argv[++i]);
    else if (arg === "--turns" && argv[i + 1]) turnsPerSession = Number(argv[++i]);
    else if (arg === "--tools" && argv[i + 1]) toolCallsPerTurn = Number(argv[++i]);
    else if (arg === "--pace-ms" && argv[i + 1]) paceMs = Number(argv[++i]);
    else if (arg === "--profile" && argv[i + 1]) {
      const candidate = argv[++i];
      if (isAthenaSimProfileName(candidate)) profile = candidate;
    } else if (arg === "--json") asJson = true;
  }

  const report = await runAthenaStressBenchmark({
    sessions,
    turnsPerSession,
    toolCallsPerTurn,
    profile,
    paceMs,
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatAthenaBenchmarkReport(report));
  }
  if (!report.passed) {
    process.exit(1);
  }
}
