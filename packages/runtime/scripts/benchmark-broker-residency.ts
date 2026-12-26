/**
 * Run in a fresh process with a temporary HOME. To compare against the base,
 * copy this script alone to the same relative location there and pass --base.
 * No listener, agent, network or service supervision is involved.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlightRecord, InvocationRequest } from "@openscout/protocol";
import { createInMemoryControlRuntime } from "../src/broker.js";
import { memoryUsageMb } from "../src/memory-snapshot.js";
import { createSpineDaemonBridge } from "../src/spine/daemon-bridge.js";
import { SpineBrokerStore } from "../src/spine-broker-store.js";

const base = process.argv.includes("--base");
const controlHome = mkdtempSync(join(tmpdir(), "broker-residency-"));
const bridge = await createSpineDaemonBridge({ controlHome, nodeId: "bench", auxStore: null, endpointGcIntervalMs: 0 });
try {
  const store = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });
  const pair = (i: number) => {
    const invocation: InvocationRequest = {
      id: "inv" + i, requesterId: "a", requesterNodeId: "bench", targetAgentId: "b", action: "consult",
      task: "task" + i + "a".repeat(4096), ensureAwake: true, stream: false, createdAt: i,
      origin: { source: "unknown", sessionAddress: "s" + i },
    };
    const flight: FlightRecord = {
      id: "flt" + i, invocationId: invocation.id, requesterId: "a", targetAgentId: "b", state: "completed",
      output: "out" + i + "b".repeat(4096), startedAt: i, completedAt: i + 1,
    };
    return { invocation, flight };
  };
  async function load(start: number, apply?: (row: ReturnType<typeof pair>) => Promise<void>) {
    for (let i = start; i < start + 5000; i += 50) {
      const rows = Array.from({ length: 50 }, (_, j) => pair(i + j));
      await store.commitEntries(rows.flatMap(({ invocation, flight }) => [
        { kind: "invocation.record" as const, invocation }, { kind: "flight.record" as const, flight },
      ]), async () => { if (apply) for (const row of rows) await apply(row); });
    }
  }
  await load(1);
  Bun.gc(true);
  const runtime = createInMemoryControlRuntime(store.hydrateWorkingSnapshot());
  const legacy = base ? new Map(Object.entries(runtime.peek().invocations)) : undefined;
  const repo = base ? undefined : new (await import("../src/broker-residency.js")).BrokerResidency(runtime, store);
  function sample(stage: string) {
    const { rssMb, heapUsedMb } = memoryUsageMb();
    console.log(JSON.stringify({ stage, rssMb, heapUsedMb, invocations: Object.keys(runtime.peek().invocations).length,
      flights: Object.keys(runtime.peek().flights).length, legacyEntries: legacy?.size }));
  }
  sample("post-hydration");
  await load(5001, async ({ invocation, flight }) => {
    await runtime.commitInvocation(invocation, { ...flight, state: "running", output: undefined, completedAt: undefined });
    legacy?.set(invocation.id, invocation);
    await runtime.upsertFlight(flight);
  });
  sample("post-workload");
  repo?.rotate();
  sample("post-eviction");
  if (base) {
    // The old build has no shrink API. Exercise the same handles for comparison.
    const pool = bridge.kernel.reader as unknown as { readers: typeof bridge.kernel.writer.db[] };
    for (const db of [bridge.kernel.writer.db, ...pool.readers]) db.exec("PRAGMA shrink_memory");
  } else store.shrinkMemory();
  sample("post-SQLite-trim");
  Bun.gc(true);
  sample("post-GC");
} finally {
  bridge.close();
  rmSync(controlHome, { recursive: true, force: true });
}
