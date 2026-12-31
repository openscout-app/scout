import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flightPermissionRefusals, type FlightRecord } from "@openscout/protocol";

import { keepFlightRefusals } from "./broker-blocked-reply.js";
import {
  drainPermissionRefusals,
  permissionRefusalMessage,
  permissionRefusalNotice,
  spoolPermissionRefusal,
  withFlightRefusal,
  type PermissionRefusal,
} from "./permission-refusals.js";

const refusal: PermissionRefusal = {
  harness: "claude", sessionId: "headless-1", cwd: "/tmp/project", tool: "WebSearch", command: "bun test",
  refusedBy: "scout", reason: "Scout's runtime could not be reached.", at: 1_000,
};
const flight = (metadata?: FlightRecord["metadata"]): FlightRecord => ({
  id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "worker", state: "running", ...(metadata ? { metadata } : {}),
});

test("the agent is told what happened and to report it, and the operator is told which rule", () => {
  expect(permissionRefusalMessage("WebSearch", "The operator denied this from Scout.")).toBe(
    "The operator denied this from Scout. WebSearch did not run. Do not work around this. Carry on with what you can do without it, and name this refused call and its reason in your hand-back.");
  expect(permissionRefusalNotice({ ...refusal, reason: "Denied.", detail: "deny rule WebSearch" }, "Worker"))
    .toBe("Worker was refused WebSearch (bun test). Denied. [deny rule WebSearch]");
});

test("a repeated refusal is counted on one entry of the flight", () => {
  const once = flight({ permissionRefusals: withFlightRefusal(flight(), refusal) });
  const twice = flight({ permissionRefusals: withFlightRefusal(once, { ...refusal, at: 2_000 }) });
  expect(flightPermissionRefusals(twice)).toEqual([{ tool: "WebSearch", reason: refusal.reason, refusedBy: "scout", at: 2_000, count: 2 }]);
  expect(withFlightRefusal(twice, { ...refusal, tool: "Write" })).toHaveLength(2);
});

test("a status update built from an older copy of the flight keeps the refusal", () => {
  const refused = flight({ permissionRefusals: withFlightRefusal(flight(), refusal) });
  const stale: FlightRecord = { ...flight({ note: "older copy" }), state: "completed", output: "done" };
  expect(keepFlightRefusals(refused, stale)).toMatchObject({ state: "completed", metadata: { note: "older copy", permissionRefusals: [{ tool: "WebSearch" }] } });
  const plain = flight();
  expect(keepFlightRefusals(plain, stale)).toBe(stale);
});

test("a hook's note is private, is recorded once, and stays until it is recorded", async () => {
  const root = await mkdtemp(join(tmpdir(), "openscout-refusals-"));
  const directory = join(root, "spool");
  try {
    expect(await drainPermissionRefusals(async () => undefined, directory)).toBe(0);
    await spoolPermissionRefusal(refusal, directory);
    const [name] = await readdir(directory);
    expect((await stat(join(directory, name!))).mode & 0o777).toBe(0o600);
    await expect(drainPermissionRefusals(async () => { throw new Error("not yet"); }, directory)).rejects.toThrow("not yet");
    const seen: PermissionRefusal[] = [];
    expect(await drainPermissionRefusals(async (entry) => { seen.push(entry); }, directory)).toBe(1);
    expect(seen).toEqual([refusal]);
    expect(await readdir(directory)).toEqual([]);
    // A note cannot pose as the operator's decision, and one that does not read is dropped.
    await writeFile(join(directory, "1.json"), JSON.stringify({ ...refusal, refusedBy: "operator" }));
    await writeFile(join(directory, "2.json"), "not json");
    expect(await drainPermissionRefusals(async (entry) => { expect(entry.refusedBy).toBe("scout"); }, directory)).toBe(1);
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
