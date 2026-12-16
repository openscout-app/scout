import { describe, expect, test } from "bun:test";

import {
  BrokerOperatorAttentionService,
  DEFAULT_DESKTOP_FIRST_MS,
  permissionDecisionKey,
  type OperatorPresenceState,
  type PermissionAttentionState,
  type PermissionRequestInput,
} from "./broker-operator-attention-service.js";
import type { MobilePushAlert, MobilePushBroadcastResult } from "./mobile-push.js";
import {
  OperatorDesktopPresence,
  parseOperatorDesktopPresenceReport,
} from "./operator-desktop-presence.js";

type Timer = { run: () => void; delayMs: number; cancelled: boolean };

function delivered(): MobilePushBroadcastResult {
  return { attemptedCount: 1, deliveredCount: 1, skippedCount: 0, failedCount: 0, configMissing: false, failures: [] };
}

/** A service whose clock, timers, presence, request state and phone are all fakes. */
function harness(input: {
  presence?: OperatorPresenceState | (() => OperatorPresenceState) | null;
  states?: Record<string, PermissionAttentionState | undefined>;
  stateReader?: (requestId: string) => PermissionAttentionState | undefined;
  desktopBanners?: () => boolean;
  broadcast?: (alert: MobilePushAlert) => Promise<MobilePushBroadcastResult>;
} = {}) {
  let now = 1_000_000;
  const alerts: MobilePushAlert[] = [];
  const logs: string[] = [];
  const warnings: string[] = [];
  const timers: Timer[] = [];
  const states: Record<string, PermissionAttentionState | undefined> = { ...input.states };
  const presence = input.presence === undefined ? "active" : input.presence;
  const service = new BrokerOperatorAttentionService({
    nodeId: "node-1",
    systemActorId: "scout.system",
    operatorActorId: "operator",
    createId: (prefix) => `${prefix}-1`,
    ensureBrokerActorForDelivery: async () => undefined,
    ensureBrokerDeliveryConversation: async () => { throw new Error("unused"); },
    messageVisibilityForConversation: () => "workspace",
    postConversationMessage: async () => undefined,
    broadcastApnsAlertToActiveMobileDevices: async (alert) => {
      alerts.push(alert);
      return input.broadcast ? input.broadcast(alert) : delivered();
    },
    warn: (message) => warnings.push(message),
    log: (message) => logs.push(message),
    now: () => now,
    ...(presence === null ? {} : { operatorPresence: typeof presence === "function" ? presence : () => presence }),
    permissionAttention: input.stateReader ?? ((requestId) => requestId in states ? states[requestId] : { open: true }),
    ...(input.desktopBanners ? { desktopBanners: input.desktopBanners } : {}),
    schedule: (run, delayMs) => {
      const timer: Timer = { run, delayMs, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
  });
  return {
    service, alerts, logs, warnings, timers, states,
    advance(ms: number) { now += ms; },
    get now() { return now; },
    /** Fires every live timer, as if the desktop-first window ran out. */
    async elapse() {
      now += DEFAULT_DESKTOP_FIRST_MS;
      for (const timer of timers.splice(0)) if (!timer.cancelled) timer.run();
      await settle();
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function permission(requestId: string, input: Partial<PermissionRequestInput> = {}): PermissionRequestInput {
  return {
    requestId,
    text: "Bash command\n  bun test\nDo you want to proceed?",
    view: { view: "turn.approve.command", command: "bun test" },
    agentId: "session-a",
    requesterNodeId: "node-1",
    projectRoot: "/work/app",
    sessionId: "session-a",
    ...input,
  };
}

function pushedIds(alerts: MobilePushAlert[]): unknown[] {
  return alerts.map((alert) => alert.payload?.requestId);
}

describe("permission alerts when the operator is away or unknown", () => {
  test("no presence reader keeps the immediate alert", async () => {
    const h = harness({ presence: null });
    h.service.queuePermissionRequest(permission("p-1"));
    await settle();
    expect(pushedIds(h.alerts)).toEqual(["p-1"]);
    expect(h.timers).toHaveLength(0);
  });

  test("an away or unknown desktop rings the phone at once", async () => {
    for (const presence of ["away", "unknown"] as const) {
      const h = harness({ presence });
      h.service.queuePermissionRequest(permission("p-1"));
      await settle();
      expect(pushedIds(h.alerts)).toEqual(["p-1"]);
      expect(h.timers).toHaveLength(0);
    }
  });

  test("a request with no readable state still alerts at once", async () => {
    const h = harness({ states: { "p-1": undefined } });
    h.service.queuePermissionRequest(permission("p-1"));
    await settle();
    expect(pushedIds(h.alerts)).toEqual(["p-1"]);
  });

  test("a presence or state reader that throws fails toward the alert", async () => {
    const broken = harness({ presence: () => { throw new Error("presence down"); } });
    broken.service.queuePermissionRequest(permission("p-1"));
    const brokenState = harness({ stateReader: () => { throw new Error("store down"); } });
    brokenState.service.queuePermissionRequest(permission("p-2"));
    await settle();
    expect(pushedIds(broken.alerts)).toEqual(["p-1"]);
    expect(pushedIds(brokenState.alerts)).toEqual(["p-2"]);
  });

  test("a request already resolved when it is queued never rings", async () => {
    const h = harness({ presence: "away", states: { "p-1": { open: false } } });
    h.service.queuePermissionRequest(permission("p-1"));
    await settle();
    expect(h.alerts).toHaveLength(0);
    expect(h.logs).toContain("[openscout-runtime] permission push p-1: skipped: resolved before the alert");
  });
});

describe("permission alerts when the desktop is active", () => {
  test("a routine request shows on the desktop first, then rings once if still open", async () => {
    const h = harness();
    h.service.queuePermissionRequest(permission("p-1"));
    await settle();
    expect(h.alerts).toHaveLength(0);
    expect(h.timers.map((timer) => timer.delayMs)).toEqual([DEFAULT_DESKTOP_FIRST_MS]);
    await h.elapse();
    expect(pushedIds(h.alerts)).toEqual(["p-1"]);
    expect(h.alerts[0]).toMatchObject({ urgency: "interrupt", payload: { kind: "permission_request", itemId: "p-1" } });
    expect(h.alerts[0]?.payload).not.toHaveProperty("groupedRequestIds");
  });

  test("urgent requests and high-risk dialogs ring at once", async () => {
    const h = harness();
    h.service.queuePermissionRequest(permission("p-urgent", { urgent: true }));
    h.service.queuePermissionRequest(permission("p-high", { view: { view: "turn.approve.command", command: "rm -rf build", risk: "high" } }));
    await settle();
    expect(pushedIds(h.alerts)).toEqual(["p-urgent", "p-high"]);
    expect(h.timers).toHaveLength(0);
  });

  test("desktop banners turned off keep the immediate alert", async () => {
    const h = harness({ desktopBanners: () => false });
    h.service.queuePermissionRequest(permission("p-1"));
    await settle();
    expect(pushedIds(h.alerts)).toEqual(["p-1"]);
  });

  test("answered on the desktop before escalation: no phone alert, the silent sync still clears phones", async () => {
    const h = harness();
    h.service.queuePermissionRequest(permission("p-1"));
    h.states["p-1"] = { open: false };
    await h.service.sendPermissionResolvedNotice({ requestId: "p-1" });
    expect(h.timers[0]?.cancelled).toBe(true);
    await h.elapse();
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toMatchObject({ delivery: "background", urgency: "silent", payload: { kind: "permission_resolved", requestId: "p-1" } });
  });

  test("a request resolved without a notice is caught by the recheck at escalation", async () => {
    const h = harness();
    h.service.queuePermissionRequest(permission("p-1"));
    h.states["p-1"] = { open: false };
    await h.elapse();
    expect(h.alerts).toHaveLength(0);
    expect(h.logs).toContain("[openscout-runtime] permission push p-1: suppressed: resolved before escalation");
  });

  test("a request seen on the desktop does not ring the phone", async () => {
    const h = harness();
    h.service.queuePermissionRequest(permission("p-1"));
    h.states["p-1"] = { open: true, seen: true };
    await h.elapse();
    expect(h.alerts).toHaveLength(0);
    expect(h.logs).toContain("[openscout-runtime] permission push p-1: suppressed: seen on the desktop");
  });

  test("a request that expires during the window stays quiet; one ending inside the window rings at once", async () => {
    const h = harness();
    h.states["p-late"] = { open: true, expiresAt: h.now + DEFAULT_DESKTOP_FIRST_MS + 5_000 };
    h.service.queuePermissionRequest(permission("p-late"));
    h.advance(5_001);
    await h.elapse();
    expect(h.alerts).toHaveLength(0);
    expect(h.logs).toContain("[openscout-runtime] permission push p-late: suppressed: expired before escalation");

    const soon = harness();
    soon.states["p-soon"] = { open: true, expiresAt: soon.now + 5_000 };
    soon.service.queuePermissionRequest(permission("p-soon"));
    await settle();
    expect(pushedIds(soon.alerts)).toEqual(["p-soon"]);
  });

  test("the operator stepping away during the window still gets the escalation", async () => {
    let presence: OperatorPresenceState = "active";
    const h = harness({ presence: () => presence });
    h.service.queuePermissionRequest(permission("p-1"));
    presence = "away";
    await h.elapse();
    expect(pushedIds(h.alerts)).toEqual(["p-1"]);
  });
});

describe("one alert per decision", () => {
  test("the same request id never rings twice, held or sent", async () => {
    const away = harness({ presence: "away" });
    away.service.queuePermissionRequest(permission("p-1"));
    away.service.queuePermissionRequest(permission("p-1"));
    await settle();
    expect(pushedIds(away.alerts)).toEqual(["p-1"]);

    const active = harness();
    active.service.queuePermissionRequest(permission("p-1"));
    active.service.queuePermissionRequest(permission("p-1"));
    expect(active.timers).toHaveLength(1);
    await active.elapse();
    active.service.queuePermissionRequest(permission("p-1"));
    await settle();
    expect(pushedIds(active.alerts)).toEqual(["p-1"]);
    expect(active.logs.filter((line) => line.endsWith("skipped: already alerted for this request"))).toHaveLength(2);
  });

  test("identical held decisions escalate as one alert that names every request", async () => {
    const h = harness();
    h.service.queuePermissionRequest(permission("p-1"));
    h.service.queuePermissionRequest(permission("p-2"));
    await h.elapse();
    expect(pushedIds(h.alerts)).toEqual(["p-1"]);
    expect(h.alerts[0]?.payload).toMatchObject({ requestId: "p-1", groupedRequestIds: ["p-2"] });
    expect(h.logs.some((line) => line.includes("permission push p-1: delivered to 1 of 1") && line.endsWith("(with p-2)"))).toBe(true);
  });

  test("distinct decisions each keep their own alert", async () => {
    const h = harness();
    h.service.queuePermissionRequest(permission("p-1"));
    h.service.queuePermissionRequest(permission("p-other-command", { view: { view: "turn.approve.command", command: "git push" } }));
    h.service.queuePermissionRequest(permission("p-other-session", { sessionId: "session-b" }));
    h.service.queuePermissionRequest(permission("p-other-agent", { agentId: "session-c" }));
    h.service.queuePermissionRequest(permission("p-always", { canAlwaysAllow: true }));
    await h.elapse();
    expect(pushedIds(h.alerts).sort()).toEqual(["p-1", "p-always", "p-other-agent", "p-other-command", "p-other-session"]);
    for (const alert of h.alerts) expect(alert.payload).not.toHaveProperty("groupedRequestIds");
  });

  test("a resolved member drops out of its group; the open one still rings", async () => {
    const h = harness();
    h.service.queuePermissionRequest(permission("p-1"));
    h.service.queuePermissionRequest(permission("p-2"));
    h.states["p-1"] = { open: false };
    await h.elapse();
    expect(pushedIds(h.alerts)).toEqual(["p-2"]);
    expect(h.alerts[0]?.payload).not.toHaveProperty("groupedRequestIds");
  });

  test("the decision key separates what differs and ignores the request id", () => {
    expect(permissionDecisionKey(permission("a"))).toBe(permissionDecisionKey(permission("b")));
    expect(permissionDecisionKey(permission("a"))).not.toBe(permissionDecisionKey(permission("a", { projectRoot: "/work/other" })));
    expect(permissionDecisionKey(permission("a", { view: undefined, text: "x" })))
      .not.toBe(permissionDecisionKey(permission("a", { view: undefined, text: "y" })));
  });
});

describe("delivery failures", () => {
  test("a thrown send is reported and a later notify for the same request may retry", async () => {
    let fail = true;
    const h = harness({
      presence: "away",
      broadcast: async () => { if (fail) throw new Error("relay unreachable"); return delivered(); },
    });
    h.service.queuePermissionRequest(permission("p-1"));
    await settle();
    expect(h.logs).toContain("[openscout-runtime] permission push p-1: failed: relay unreachable");
    expect(h.warnings.some((line) => line.includes("failed to notify operator about permission request: relay unreachable"))).toBe(true);
    fail = false;
    h.service.queuePermissionRequest(permission("p-1"));
    await settle();
    expect(pushedIds(h.alerts)).toEqual(["p-1", "p-1"]);
  });

  test("an escalated send reports device failures as any other push", async () => {
    const h = harness({
      broadcast: async () => ({ attemptedCount: 1, deliveredCount: 0, skippedCount: 0, failedCount: 1, configMissing: false,
        failures: [{ deviceId: "phone-1", tokenSuffix: "abcd", status: 410, reason: "Unregistered" }] }),
    });
    h.service.queuePermissionRequest(permission("p-1"));
    await h.elapse();
    expect(h.logs).toContain("[openscout-runtime] permission push p-1: failed: Unregistered in 0ms");
    expect(h.warnings.some((line) => line.includes("phone-1 (abcd): Unregistered"))).toBe(true);
  });
});

describe("OperatorDesktopPresence", () => {
  test("reads unknown before any report and after the report goes stale", () => {
    let now = 0;
    const presence = new OperatorDesktopPresence({ now: () => now, staleAfterMs: 1_000 });
    expect(presence.state()).toBe("unknown");
    expect(presence.report({ state: "active" })).toBe("active");
    now = 1_000;
    expect(presence.state()).toBe("active");
    now = 1_001;
    expect(presence.state()).toBe("unknown");
    expect(presence.report({ state: "away" })).toBe("away");
  });

  test("remembers what the desktop showed until the request settles", () => {
    const presence = new OperatorDesktopPresence();
    presence.report({ state: "active", seen: ["p-1"] });
    expect(presence.seen("p-1")).toBe(true);
    expect(presence.seen("p-2")).toBe(false);
    presence.forget("p-1");
    expect(presence.seen("p-1")).toBe(false);
  });

  test("keeps a bounded set of seen ids", () => {
    const presence = new OperatorDesktopPresence();
    for (let i = 0; i < 600; i += 1) presence.report({ state: "active", seen: [`p-${i}`] });
    expect(presence.seen("p-0")).toBe(false);
    expect(presence.seen("p-599")).toBe(true);
  });

  test("rejects malformed reports", () => {
    expect(parseOperatorDesktopPresenceReport({ state: "active", seen: ["p-1", "p-1"] })).toEqual({ state: "active", seen: ["p-1"] });
    expect(() => parseOperatorDesktopPresenceReport({ state: "busy" })).toThrow("state must be active or away");
    expect(() => parseOperatorDesktopPresenceReport({ state: "active", seen: "p-1" })).toThrow("seen must be");
    expect(() => parseOperatorDesktopPresenceReport({ state: "active", seen: [""] })).toThrow("seen must be");
    expect(() => parseOperatorDesktopPresenceReport({ state: "active", seen: Array.from({ length: 65 }, (_, i) => `p-${i}`) })).toThrow("seen must be");
    expect(() => parseOperatorDesktopPresenceReport({ state: "active", decide: "once" })).toThrow("Unknown field: decide");
    expect(() => parseOperatorDesktopPresenceReport(["active"])).toThrow("Expected an object");
  });
});
