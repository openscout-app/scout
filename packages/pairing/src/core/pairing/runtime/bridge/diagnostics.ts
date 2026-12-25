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
