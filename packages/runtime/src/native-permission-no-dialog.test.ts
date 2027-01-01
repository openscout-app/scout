import { describe, expect, test } from "bun:test";
import { assertValidCollaborationRecord, type QuestionRecord } from "@openscout/protocol";

import { BrokerPermissionService, pendingPermissionsView, type PermissionDecisionLog } from "./broker-permission-service.js";
import type { ClaudeSessionRecord } from "./claude-session-records.js";
import {
  NativePermissionRequests,
  NO_CARD_REASON,
  OPERATOR_DENIED_REASON,
  RULE_DENIED_REASON,
  type NativePermissionAsk,
  type NativePermissionDeps,
  type NativePermissionOutcome,
} from "./native-permission.js";
import type { PermissionRefusal } from "./permission-refusals.js";
import type { PermissionSupervisorVerdict } from "./permission-supervisor.js";

/** A headless session as Claude Code records it: `busy` even while it waits on a permission. */
const headless: ClaudeSessionRecord = {
  pid: 4242, sessionId: "headless-1", cwd: "/tmp/project", startedAt: 1, procStart: "start-1", kind: "interactive", entrypoint: "sdk-cli",
  version: "2.1.358", tmux: null, name: null, nameSource: null, status: "busy", statusUpdatedAt: 2, recordPath: "/sessions/4242.json",
};
const ask: NativePermissionAsk = {
  harness: "claude", sessionId: "headless-1", cwd: "/tmp/project", toolName: "WebSearch", toolInput: { query: "bun test" },
  dialog: "none", requestKey: "claude:hook-1",
};
const policyAllows: PermissionSupervisorVerdict = { act: "continue", level: "workspace", reason: "workspace continues workspace", risk: "workspace", grant: "project:/tmp/project", rule: "mode:auto", list: "mode" };
const policyAsks: PermissionSupervisorVerdict = { act: "notify", reason: "ask rule WebSearch", risk: "unknown", grant: "default", rule: "WebSearch", list: "ask" };
const policyDenies: PermissionSupervisorVerdict = { act: "deny", reason: "deny rule WebSearch", risk: "unknown", grant: "default", rule: "WebSearch", list: "deny" };

function harness(options: Partial<NativePermissionDeps> & { failRecord?: () => boolean } = {}) {
  const { failRecord, ...deps } = options;
  const records = new Map<string, QuestionRecord>();
  const log: PermissionDecisionLog[] = [];
  const notified: string[] = [];
  const refused: PermissionRefusal[] = [];
  const applied: string[] = [];
  let ids = 0;
  const createId = () => `permission-${++ids}`;
  const service = new BrokerPermissionService({
    operatorId: "operator", nodeId: "node", createId,
    record: async (record) => {
      if (failRecord?.()) throw new Error("disk full");
      assertValidCollaborationRecord(record);
      records.set(record.id, record);
    },
    read: (id) => records.get(id), requests: () => [...records.values()], flight: () => undefined,
    localInvocation: () => false, reattach: async () => ({ sessionOpen: false }),
    transition: async () => undefined, notify: () => undefined, sleep: async () => undefined, log: (entry) => { log.push(entry); },
  });
  const native = new NativePermissionRequests({
    permissions: service, directory: "/sessions", createId, readRecords: async () => [headless], readRecord: async () => headless,
    watch: () => () => undefined, notify: ({ requestId }) => { notified.push(requestId); },
    onRefused: (refusal) => { refused.push(refusal); }, onSupervisorDecision: (_ask, verdict) => { applied.push(verdict.act); },
    deliveryTimeoutMs: 1_000, ...deps,
  });
  const open = async (over: Partial<NativePermissionAsk> = {}): Promise<string> => {
    const opened = await native.open({ ...ask, ...over });
    if (!("requestId" in opened)) throw new Error(`no request: ${JSON.stringify(opened)}`);
    return opened.requestId;
  };
  /** Waits until the request behind the hook's id is a card the operator can answer. */
  const card = async (id: string) => {
    for (let turn = 0; turn < 200 && !notified.includes(id); turn++) await Bun.sleep(5);
    const [pending] = pendingPermissionsView(service.listPending(), { id });
    if (!pending) throw new Error(`no card for ${id}`);
    return pending;
  };
  const answer = async (id: string, decision: "once" | "deny"): Promise<NativePermissionOutcome> => {
    const { version } = await card(id);
    const poll = native.wait(id, 1_000);
    await service.decide(id, version, decision);
    return poll;
  };
  return { service, native, records, log, notified, refused, applied, open, card, answer };
}

/** Trips the breaker the way a flapping session does: requests that close with nobody's answer. */
async function tripBreaker(h: ReturnType<typeof harness>): Promise<void> {
  for (let turn = 0; turn < 4; turn++) {
    const id = await h.service.raise({
      actorId: "native:claude:headless-1", native: {},
      prompt: { sessionId: "headless-1", projectRoot: "/tmp/project", text: "x", version: `flap-${turn}`, decisions: ["once", "deny"], isCurrent: async () => true, answer: async () => undefined },
    });
    await h.service.withdraw(id, "Permission hook lease expired before a decision.");
  }
  expect(h.service.isSessionFlapTripped("headless-1")).toBe(true);
}

describe("a permission request from a session with no dialog", () => {
  test("without a live session record it is held as a card, not skipped", async () => {
    const h = harness({ readRecords: async () => [], supervisor: () => policyAsks });
    const id = await h.open();
    expect(await h.card(id)).toMatchObject({ heldBy: "rule", reason: "ask rule WebSearch", sessionId: "headless-1" });
    expect(await h.answer(id, "once")).toEqual({ state: "decided", decision: "allow" });
    expect(h.refused).toEqual([]);
  });

  test("a registry that cannot be read does not lose the card", async () => {
    const h = harness({ readRecords: async () => { throw new Error("scan limit"); } });
    expect(await h.card(await h.open())).toMatchObject({ heldBy: "unassessed" });
  });

  test("asked again after a runtime restart it is held, although a headless session never says it is waiting", async () => {
    const h = harness({ supervisor: () => policyAsks });
    const id = await h.open({ reopen: true });
    expect((await h.card(id)).heldBy).toBe("rule");
  });

  test("while the breaker is open it is held for the operator, and the policy's approval does not apply", async () => {
    const h = harness({ supervisor: () => policyAllows });
    await tripBreaker(h);
    const id = await h.open();
    expect(await h.card(id)).toMatchObject({ heldBy: "breaker", reason: expect.stringContaining("automatic approval is paused") });
    expect(h.applied).toEqual([]);
    expect(h.log.at(-1)).toMatchObject({ decision: "asked", requestId: id, verdict: { heldBy: "breaker" } });
    expect(await h.native.wait(id, 0)).toEqual({ state: "open" });
  });

  test("a slow reviewer delays the decision, never the id the hook waits on", async () => {
    let finish!: () => void;
    const reviewed = new Promise<void>((resolve) => { finish = resolve; });
    let reviews = 0;
    const h = harness({ supervisor: () => policyAllows, reviewAutoContinue: async () => { reviews++; await reviewed; return { mode: "allow_now" }; } });
    const id = await h.open();
    // A hook whose first open timed out asks again with the same key and gets the same request.
    expect(await h.open()).toBe(id);
    expect(await h.native.wait(id, 0)).toEqual({ state: "open" });
    finish();
    expect(await h.native.wait(id, 1_000)).toEqual({ state: "decided", decision: "allow" });
    expect(reviews).toBe(1);
    expect(h.applied).toEqual(["continue"]);
    // A repeated poll reads the same answer without recording it twice.
    expect(await h.native.wait(id, 0)).toEqual({ state: "decided", decision: "allow" });
    expect(h.applied).toEqual(["continue"]);
  });

  test("a reviewer that pauses the call is named on the card", async () => {
    const h = harness({ supervisor: () => policyAllows, reviewAutoContinue: async () => ({ mode: "hold" }) });
    expect(await h.card(await h.open())).toMatchObject({ heldBy: "reviewer" });
  });

  test("a call shortened to fit is held for the operator even when the policy would allow it", async () => {
    const h = harness({ supervisor: () => policyAllows });
    expect(await h.card(await h.open({ truncated: true }))).toMatchObject({ heldBy: "size" });
    expect(h.applied).toEqual([]);
  });

  test("an operator's no and a deny rule both tell the agent why, and report the refusal once", async () => {
    const asked = harness({ supervisor: () => policyAsks });
    const id = await asked.open();
    expect(await asked.answer(id, "deny")).toEqual({ state: "decided", decision: "deny", reason: OPERATOR_DENIED_REASON });
    expect(asked.refused).toMatchObject([{ tool: "WebSearch", command: "bun test", refusedBy: "operator", reason: OPERATOR_DENIED_REASON, requestId: id }]);

    const ruled = harness({ supervisor: () => policyDenies });
    const denied = await ruled.open();
    expect(await ruled.native.wait(denied, 1_000)).toEqual({ state: "decided", decision: "deny", reason: RULE_DENIED_REASON });
    // The agent never learns the rule; the operator does.
    expect(ruled.refused).toMatchObject([{ refusedBy: "rule", reason: RULE_DENIED_REASON, detail: "deny rule WebSearch" }]);
    expect(ruled.applied).toEqual(["deny"]);
    await ruled.native.wait(denied, 0);
    expect(ruled.refused).toHaveLength(1);
  });

  test("a hook that went away during the review leaves no card behind", async () => {
    let finish!: () => void;
    const reviewed = new Promise<void>((resolve) => { finish = resolve; });
    const h = harness({ supervisor: () => policyAllows, leaseMs: 5, reviewAutoContinue: async () => { await reviewed; return { mode: "hold" }; } });
    await h.open();
    await Bun.sleep(30);
    finish();
    await Bun.sleep(30);
    expect(h.service.listPending()).toEqual([]);
    expect(h.notified).toEqual([]);
  });

  test("no failure ends in an approval", async () => {
    const failures: Array<[string, Parameters<typeof harness>[0]]> = [
      ["the policy throws", { supervisor: () => { throw new Error("bad policy"); } }],
      ["there is no policy", {}],
      ["the reviewer throws", { supervisor: () => policyAllows, reviewAutoContinue: async () => { throw new Error("no model"); } }],
      ["the registry cannot be read", { supervisor: () => policyAsks, readRecords: async () => { throw new Error("scan limit"); } }],
      ["the card cannot be written", { supervisor: () => policyAsks, failRecord: () => true }],
    ];
    for (const [why, options] of failures) {
      const h = harness(options);
      const id = await h.open();
      await Bun.sleep(20);
      const outcome = await h.native.wait(id, 0);
      if (outcome.state === "open") {
        expect([why, (await h.card(id)).id]).toEqual([why, id]);
      } else {
        expect([why, outcome]).toEqual([why, { state: "decided", decision: "deny", reason: NO_CARD_REASON }]);
        expect(h.refused).toMatchObject([{ refusedBy: "scout", reason: NO_CARD_REASON }]);
      }
      expect([why, h.applied]).toEqual([why, []]);
    }
  });
});

describe("a session with a dialog keeps handing back", () => {
  const { dialog: _dialog, ...dialogAsk } = ask;
  const waiting = { ...headless, entrypoint: "cli", status: "waiting" as const };

  test("with no record, on a reopen it no longer waits on, and while the breaker is open", async () => {
    expect(await harness({ readRecords: async () => [] }).native.open(dialogAsk)).toEqual({ skipped: "no_live_session" });
    expect(await harness({ readRecords: async () => [{ ...waiting, status: "busy" }] }).native.open({ ...dialogAsk, reopen: true })).toEqual({ skipped: "no_live_session" });
    const h = harness({ readRecords: async () => [waiting], supervisor: () => policyAllows });
    await tripBreaker(h);
    expect(await h.native.open(dialogAsk)).toEqual({ skipped: "defer" });
  });

  test("a denial carries no reason and reports no refusal", async () => {
    const h = harness({ readRecords: async () => [waiting], supervisor: () => policyAsks });
    const id = await h.open({ dialog: undefined });
    expect(await h.answer(id, "deny")).toEqual({ state: "decided", decision: "deny" });
    expect(h.refused).toEqual([]);
  });
});
