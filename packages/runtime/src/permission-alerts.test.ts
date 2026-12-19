import { expect, test } from "bun:test";
import { parsePermissionDesktopReport, PermissionAlerts, type PermissionAlertState } from "./permission-alerts.js";

function fixture() {
  let now = 100_000;
  const live = new Map<string, PermissionAlertState>();
  const timers = new Map<() => void, number>();
  const sent: string[] = [];
  const alerts = new PermissionAlerts(id => live.get(id) ?? { version: "v1" }, () => now, (ms, fire) => {
    timers.set(fire, now + ms);
    return () => { timers.delete(fire); };
  });
  function advance(ms: number) {
    now += ms;
    for (const [fire, due] of timers) if (due <= now) fire();
  }
  function queue(...ids: string[]) {
    for (const id of ids) alerts.queue(id, async () => { sent.push(id); });
  }
  return { alerts, live, timers, sent, advance, queue };
}

test("only a local foreground review of the live request version suppresses that alert", () => {
  const f = fixture();
  f.alerts.report({ active: true });
  f.queue("one", "two", "three");
  f.alerts.report({ active: true, seen: { requestId: "one", version: "v1" } });
  f.alerts.report({ active: true, seen: { requestId: "two", version: "stale" } });
  f.advance(7_999);
  f.queue("one", "two");
  expect(f.sent).toEqual([]);
  f.advance(1);
  expect(f.sent).toEqual(["two", "three"]);
  f.queue("two");
  expect(f.sent).toHaveLength(2);
  f.live.set("one", { version: "v2" });
  f.queue("one");
  f.alerts.report({ active: true, seen: { requestId: "one", version: "v1" } });
  f.advance(8_000);
  expect(f.sent).toEqual(["two", "three", "one"]);
  expect(f.timers.size).toBe(0);
});

test("automatic approvals stay quiet and can become actionable after revocation", () => {
  const f = fixture();
  f.live.set("countdown", "automatic");
  f.queue("countdown");
  f.alerts.report({ active: true });
  f.queue("queued");
  f.live.set("queued", "automatic");
  f.advance(8_000);
  expect(f.sent).toEqual([]);
  expect(f.timers.size).toBe(0);
  f.alerts.report({ active: false });
  f.live.set("countdown", { version: "v2" });
  f.queue("countdown", "countdown");
  expect(f.sent).toEqual(["countdown"]);
});

test("unknown, away, stale and urgent requests go directly to the phone", () => {
  const f = fixture();
  f.queue("unknown");
  f.alerts.report({ active: true });
  f.queue("waiting");
  f.live.set("escalation", "urgent");
  f.queue("escalation");
  expect(f.sent).toEqual(["unknown", "escalation"]);
  f.alerts.report({ active: false });
  f.queue("away");
  f.alerts.report({ active: true });
  f.advance(45_000);
  f.queue("stale");
  expect(f.sent).toEqual(["unknown", "escalation", "waiting", "away", "stale"]);
  expect(f.timers.size).toBe(0);
});

test("expiry, a hold or resolution cancels a pending push and an escalation can shorten the wait", () => {
  const f = fixture();
  f.alerts.report({ active: true });
  f.queue("expired", "held", "resolved", "urgent");
  f.live.set("expired", "closed");
  f.live.set("held", "held");
  f.alerts.finish("resolved");
  f.live.set("urgent", "urgent");
  f.alerts.queue("urgent", async () => { f.sent.push("updated"); });
  expect(f.sent).toEqual(["updated"]);
  f.advance(9_000);
  expect(f.sent).toEqual(["updated"]);
  expect(f.timers.size).toBe(0);
});

test("a failed broadcast may be explicitly retried and overload bounds the number of timers", async () => {
  const f = fixture();
  f.alerts.queue("one", async () => { throw new Error("unavailable"); });
  await Promise.resolve();
  f.queue("one");
  expect(f.sent).toEqual(["one"]);
  f.alerts.report({ active: true });
  f.queue(...Array.from({ length: 513 }, (_, i) => String(i)));
  expect(f.timers.size).toBe(512);
  expect(f.sent).toEqual(["one", "512"]);
  f.alerts.report({ active: false });
  expect(f.timers.size).toBe(0);
  expect(new Set(f.sent).size).toBe(514);
});

test("a desktop report cannot carry a decision or pre-acknowledge an unseen request", () => {
  for (const bad of [null, {}, { active: 1 }, { active: true, decision: "allow" },
    { active: false, seen: { requestId: "one", version: "v1" } },
    { active: true, seen: { requestId: "one" } },
    { active: true, seen: { requestId: "one", version: "v1", decision: "allow" } }]) {
    expect(parsePermissionDesktopReport(bad)).toBeNull();
  }
  const f = fixture();
  f.alerts.report({ active: true, seen: { requestId: "one", version: "v1" } });
  f.queue("one");
  f.advance(8_000);
  expect(f.sent).toEqual(["one"]);
});
