import { describe, expect, test } from "bun:test";
import { flightPermissionRefusals, type FlightRecord } from "@openscout/protocol";

import { permissionRecordRow } from "./continuation/permission-log.js";
import { permissionRefusalAuditEntry, PermissionRefusalReporter, type PermissionRefusalNoticeInput } from "./permission-refusal-reporter.js";
import type { PermissionRefusal } from "./permission-refusals.js";

const refusal: PermissionRefusal = {
  harness: "claude", sessionId: "headless-1", cwd: "/tmp/project", tool: "WebSearch", command: "bun test",
  refusedBy: "scout", reason: "Scout's runtime could not be reached.", at: 1_000,
};

function harness(options: { flight?: FlightRecord | null; notifyFails?: () => boolean; flightFails?: boolean } = {}) {
  const flights = new Map<string, FlightRecord>();
  const start = options.flight === undefined
    ? { id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "worker", state: "running" as const } : options.flight;
  if (start) flights.set(start.id, start);
  const notices: PermissionRefusalNoticeInput[] = [];
  const audited: Array<{ refusal: PermissionRefusal; agentId: string }> = [];
  const warnings: string[] = [];
  const clock = { now: 10_000 };
  const reporter = new PermissionRefusalReporter({
    flightFor: () => start ? flights.get(start.id) ?? null : null,
    updateFlight: async (id, refusals) => {
      if (options.flightFails) throw new Error("disk full");
      const flight = flights.get(id)!;
      flights.set(id, { ...flight, metadata: { ...flight.metadata, permissionRefusals: refusals(flight) } });
    },
    agentName: (id) => id === "worker" ? "Worker" : "Claude session",
    notify: async (input) => {
      if (options.notifyFails?.()) throw new Error("no conversation");
      notices.push(input);
    },
    audit: (entry, agentId) => { audited.push({ refusal: entry, agentId }); }, warn: (message) => { warnings.push(message); }, now: () => clock.now,
  });
  return { reporter, notices, audited, warnings, clock, refusals: () => flightPermissionRefusals(flights.get("flt-1")) };
}

describe("a refused call in a session with no dialog", () => {
  test("nobody could decide it: the operator, the flight and the record all get it", async () => {
    const h = harness();
    await h.reporter.report(refusal);
    expect(h.notices).toMatchObject([{ agentId: "worker", text: "Worker was refused WebSearch (bun test). Scout's runtime could not be reached." }]);
    expect(h.refusals()).toEqual([{ tool: "WebSearch", reason: refusal.reason, refusedBy: "scout", at: 1_000, count: 1 }]);
    expect(h.audited).toEqual([{ refusal, agentId: "worker" }]);
  });

  test("a rule's denial is told with its rule and not recorded twice; the operator's own no is not told back", async () => {
    const h = harness();
    await h.reporter.report({ ...refusal, refusedBy: "rule", reason: "Denied.", detail: "deny rule WebSearch" });
    await h.reporter.report({ ...refusal, refusedBy: "operator", reason: "The operator denied this from Scout." });
    expect(h.notices.map((notice) => notice.text)).toEqual(["Worker was refused WebSearch (bun test). Denied. [deny rule WebSearch]"]);
    expect(h.audited).toEqual([]);
    expect(h.refusals().map((entry) => entry.refusedBy)).toEqual(["rule", "operator"]);
  });

  test("a retry of the same call adds to the count, not to the inbox; another call is its own notice", async () => {
    const h = harness();
    await h.reporter.report(refusal);
    await h.reporter.report(refusal);
    expect(h.notices).toHaveLength(1);
    expect(h.refusals()).toMatchObject([{ count: 2 }]);
    expect(h.audited).toHaveLength(2);
    await h.reporter.report({ ...refusal, command: "another search" });
    expect(h.notices).toHaveLength(2);
    h.clock.now += 11 * 60_000;
    await h.reporter.report(refusal);
    expect(h.notices).toHaveLength(3);
  });

  test("a session Scout did not dispatch has no flight and is still told", async () => {
    const h = harness({ flight: null });
    await h.reporter.report(refusal);
    expect(h.notices).toMatchObject([{ agentId: "native:claude:headless-1", flight: null }]);
    expect(h.audited).toHaveLength(1);
  });

  test("one part that fails does not stop the others", async () => {
    const flight = harness({ flightFails: true });
    await flight.reporter.report(refusal);
    expect(flight.notices).toHaveLength(1);
    expect(flight.warnings[0]).toContain("record on its flight");
    const notice = harness({ notifyFails: () => true });
    await notice.reporter.report(refusal);
    expect(notice.refusals()).toHaveLength(1);
    expect(notice.audited).toHaveLength(1);
    expect(notice.warnings[0]).toContain("tell the operator");
  });

  test("a hook's note that cannot be told yet is recorded once, when it can", async () => {
    let failing = true;
    const h = harness({ notifyFails: () => failing });
    await expect(h.reporter.reportSpooled(refusal)).rejects.toThrow("no conversation");
    expect([h.audited.length, h.refusals().length]).toEqual([0, 0]);
    failing = false;
    await h.reporter.reportSpooled(refusal);
    expect([h.notices.length, h.audited.length, h.refusals().length]).toEqual([1, 1, 1]);
  });
});

test("the permission record names Scout, not a rule or a person, and keeps the reason", () => {
  expect(permissionRecordRow(permissionRefusalAuditEntry(refusal))).toMatchObject({
    decision: "denied", list: "scout", rule: "no decision", label: "no decision", tool: "WebSearch", command: "bun test",
    reason: "Scout's runtime could not be reached.", sessionId: "headless-1", project: "/tmp/project",
  });
});
