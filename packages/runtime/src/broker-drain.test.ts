import { expect, test } from "bun:test";
import { withDrainReadiness } from "./broker-operator-http-routes.js";
import { MemoryTrim } from "./memory-snapshot.js";

test("trim checks ownership again during cooldown without exposing it to non-admins", () => {
  const idle = {
    activeInvocations: 0, activeFlights: 0, activeTasks: 0, liveChildProcesses: 0,
    managedWebServer: false, pendingDispatches: 0, pendingWrites: 0,
  };
  let blockers = idle;
  let rotations = 0;
  const control = withDrainReadiness(new MemoryTrim(() => ({ rotations: ++rotations }), () => {}), () => blockers);
  const admin = { transport: "unix-socket", operator: true } as const;
  expect(control.request(false, admin)).toEqual({ status: 403, body: { error: "local_admin_required" } });
  expect(control.request(true, admin)).toMatchObject({
    status: 200, body: { pid: process.pid, safeToDrain: true, blockers: idle, evicted: { rotations: 1 } },
  });
  for (const key of Object.keys(idle)) {
    blockers = { ...idle, [key]: key === "managedWebServer" ? true : 1 };
    expect(control.request(true, admin)).toMatchObject({
      status: 429, body: { error: "trim_cooldown", safeToDrain: false, blockers },
    });
  }
  expect(rotations).toBe(1);
});
