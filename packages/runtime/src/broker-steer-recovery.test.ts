import { expect, test } from "bun:test";
import type { FlightRecord } from "@openscout/protocol";
import { steerRecovery, steerRefusalText } from "./broker-steer-recovery.js";

const flight: FlightRecord = { id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "worker", state: "running" };

test("a refused steer names the two ways on", () => {
  const recovery = steerRecovery(flight);
  expect(recovery).toEqual({
    queue: 'scout ask --to worker "<message>"',
    replace: ["scout flight cancel flt-1", 'scout ask --continue inv-1 "<message>"'],
  });
  expect(steerRefusalText("Not sent.", recovery)).toBe('Not sent. To run it next as its own task: `scout ask --to worker "<message>"`. '
    + 'To change course now: `scout flight cancel flt-1`, then `scout ask --continue inv-1 "<message>"`. That starts a fresh session, so say what is still to do.');
});

test("a turn held on a prompt says so first, with any sign-in URL", () => {
  const held = steerRecovery({ ...flight, state: "waiting", metadata: {
    permissionRequestId: "permission-1", permissionVersion: "v-1", permissionSummary: "Bash: npm login", permissionAuth: true,
    permissionActionUrl: "https://example.com/login",
  } });
  expect(held.pendingPermission).toMatchObject({ requestId: "permission-1", version: "v-1", auth: true });
  expect(steerRefusalText("Not sent.", held)).toStartWith("Not sent. The turn is held on permission request permission-1 (Bash: npm login), "
    + "which only the operator can answer. It starts a sign-in at https://example.com/login. To run it next");
});
