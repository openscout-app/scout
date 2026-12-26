import type { Bridge } from "./bridge.ts";

// The encrypted status RPC and local HTTP probe read the same counters.
export const bridgeDiagnostics = new WeakMap<Bridge, () => Record<string, number | boolean | string>>();

type RelayCounters = {
  relayAdmittedPeers: number;
  pendingHandshakes: number;
  pendingAdmissions: number;
  activeRPCs: number;
};

// A bridge can overlap reconnect, pairing and retiring rooms. Sample the
// authoritative maps instead of mirroring peer transitions in counters.
const rooms = new WeakMap<Bridge, Set<() => RelayCounters>>();

export function trackRelayRoom(bridge: Bridge, sample: () => RelayCounters) {
  const sources = rooms.get(bridge) ?? new Set();
  rooms.set(bridge, sources);
  sources.add(sample);
  return () => sources.delete(sample);
}

export function relayDiagnostics(bridge: Bridge) {
  const sources = rooms.get(bridge);
  const totals = {
    relayRooms: sources?.size ?? 0, relayAdmittedPeers: 0,
    pendingHandshakes: 0, pendingAdmissions: 0, activeRPCs: 0,
  };
  for (const sample of sources ?? []) {
    const current = sample();
    totals.relayAdmittedPeers += current.relayAdmittedPeers;
    totals.pendingHandshakes += current.pendingHandshakes;
    totals.pendingAdmissions += current.pendingAdmissions;
    totals.activeRPCs += current.activeRPCs;
  }
  return totals;
}

// Edges reset grace even when a whole connection fits between samples.
export const noteBridgeActivity = new WeakMap<Bridge, () => void>();

let jscHeap: (() => number) | undefined;
if (typeof Bun !== "undefined") {
  void import("bun:jsc").then(({ heapStats }) => { jscHeap = () => heapStats().heapSize; });
}

export function createIdleDrain(graceMs: number, drain: () => void, now = Date.now()) {
  let idleSince = now;
  let drained = false;
  let generation = 0;
  const stats = {
    idleDrains: 0, idleDrainAt: 0, idleDrainGcMs: 0,
    idleDrainRssBefore: 0, idleDrainRssAfter: 0,
    idleDrainHeapBefore: 0, idleDrainHeapAfter: 0,
  };
  function activity(time = Date.now()) {
    idleSince = time;
    drained = false;
    generation++;
  }
  function sample(busy: boolean, time = Date.now()) {
    if (busy) activity(time);
    if (!drained && time - idleSince >= graceMs) {
      const before = process.memoryUsage();
      stats.idleDrainHeapBefore = jscHeap?.() ?? before.heapUsed;
      drain();
      const start = performance.now();
      if (typeof Bun !== "undefined") Bun.gc(true);
      stats.idleDrainGcMs = performance.now() - start;
      const after = process.memoryUsage();
      stats.idleDrainRssBefore = before.rss;
      stats.idleDrainRssAfter = after.rss;
      stats.idleDrainHeapAfter = jscHeap?.() ?? after.heapUsed;
      stats.idleDrains++;
      stats.idleDrainAt = time;
      drained = true;
    }
    return { busy, drained, generation };
  }
  return { sample, activity, stats };
}
