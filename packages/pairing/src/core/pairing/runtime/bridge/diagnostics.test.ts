import { expect, test } from "bun:test";
import { createIdleDrain, relayDiagnostics, trackRelayRoom } from "./diagnostics.ts";
import type { Bridge } from "./bridge.ts";

test("retiring relay work blocks drain and each quiet generation collects only once", () => {
  const bridge = {} as Bridge;
  const room = { relayAdmittedPeers: 1, pendingAdmissions: 0, pendingHandshakes: 0, activeRPCs: 0 };
  const leave = trackRelayRoom(bridge, () => room);
  let drains = 0;
  const idle = createIdleDrain(105, () => drains++, 0);
  function tick(now: number) {
    const c = relayDiagnostics(bridge);
    return idle.sample(Boolean(c.relayAdmittedPeers || c.activeRPCs), now);
  }
  tick(110);
  room.relayAdmittedPeers = 0;
  room.activeRPCs = 1;
  tick(220);
  leave();
  expect(tick(324).drained).toBe(false);
  expect(tick(325).drained).toBe(true);
  tick(600);
  expect(drains).toBe(1);
  idle.activity(650);
  expect(tick(700).drained).toBe(false);
  tick(755);
  expect(idle.stats.idleDrains).toBe(2);
  expect(idle.stats.idleDrainRssBefore).toBeGreaterThan(0);
});
