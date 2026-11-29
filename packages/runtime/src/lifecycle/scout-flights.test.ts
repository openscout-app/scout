import { beforeEach, expect, test } from "bun:test";

import { claudeAdapter } from "./adapters/claude.js";
import { lifecycleTail, onLifecycle } from "./index.js";
import { isScoutOwnedTurn, recordScoutFlight, resetScoutFlights, SCOUT_TURN_WINDOW_MS, scoutTurnDrops } from "./scout-flights.js";

beforeEach(resetScoutFlights);

const flight = (state: "running" | "completed" | "failed", sessionId = "native-1") =>
  ({ id: "flt-1", state, output: "done: shipped", sessionId, metadata: {} });

test("a completed Scout flight emits one scout turnEnd with its task", async () => {
  const before = lifecycleTail().length;
  await recordScoutFlight({ previous: { state: "running" }, flight: flight("completed"), invocation: { id: "inv-1" }, nodeId: "n" }, onLifecycle);
  await recordScoutFlight({ previous: { state: "completed" }, flight: flight("completed"), invocation: { id: "inv-1" }, nodeId: "n" }, onLifecycle);
  const added = lifecycleTail().slice(before);
  expect(added).toHaveLength(1);
  expect(added[0]).toMatchObject({ harness: "scout", point: "turnEnd", sessionId: "native-1", taskId: "inv-1", flightId: "flt-1" });
  expect(added[0]!.payload.reply).toBe("done: shipped");
});

test("the harness copy of a Scout-launched turn is dropped and counted", async () => {
  await recordScoutFlight({ previous: undefined, flight: flight("running"), nodeId: "n" }, onLifecycle);
  const before = lifecycleTail().length;
  await onLifecycle({ adapter: claudeAdapter("n"), point: "turnEnd", input: { session_id: "native-1", last_assistant_message: "x" }, nodeId: "n" });
  expect(lifecycleTail().length).toBe(before);
  expect(scoutTurnDrops()).toBe(1);
  // Other sessions and other points pass.
  await onLifecycle({ adapter: claudeAdapter("n"), point: "turnEnd", input: { session_id: "native-2" }, nodeId: "n" });
  await onLifecycle({ adapter: claudeAdapter("n"), point: "toolAfter", input: { session_id: "native-1" }, nodeId: "n" });
  expect(lifecycleTail().length).toBe(before + 2);
});

test("ownership ends a short time after the flight completes", async () => {
  const now = 1_000_000;
  await recordScoutFlight({ previous: { state: "running" }, flight: flight("completed"), nodeId: "n", now } as never, async () => undefined);
  expect(isScoutOwnedTurn({ harness: "claude", point: "turnEnd", sessionId: "native-1" }, now + SCOUT_TURN_WINDOW_MS - 1)).toBe(true);
  expect(isScoutOwnedTurn({ harness: "claude", point: "turnEnd", sessionId: "native-1" }, now + SCOUT_TURN_WINDOW_MS + 1)).toBe(false);
});

test("a flight without a session, or a broken record, is ignored", async () => {
  await recordScoutFlight({ previous: undefined, flight: { ...flight("completed"), sessionId: undefined }, nodeId: "n" }, onLifecycle);
  await expect(recordScoutFlight({ previous: undefined, flight: null as never, nodeId: "n" }, onLifecycle)).resolves.toBeUndefined();
});
