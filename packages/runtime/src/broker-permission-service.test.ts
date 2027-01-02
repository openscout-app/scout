import { afterEach, describe, expect, test } from "bun:test";
import { assertValidCollaborationRecord, createScoutExecutionResolution, projectFlightRecord, type FlightRecord, type InvocationRequest, type QuestionRecord } from "@openscout/protocol";
import { BrokerPermissionService, findActivePermissionInvocation, PermissionDeliveryUnconfirmedError, PermissionRequestEndedError, isDeputyEligiblePermission, permissionAnswerVia, type DeputyConsultationInput, type DeputyPermissionDecision, type PermissionDecisionLog, type PermissionReattachment } from "./broker-permission-service.js";
import { configureManagedPermissionHandler, withManagedPermissionContext } from "./managed-permission.js";
import { parseTmuxPermission, tmuxPermissionPrompt, waitForTmuxPermission } from "./tmux-permission.js";
import { waitForReadyComposer } from "./local-agents.js";
import { decideNativeToolSupervisor as superviseNative, type PermissionSupervisorVerdict } from "./permission-supervisor.js";
import { acpPermissionTool as mapAcp } from "./acp-permission-tool.js";
import { consultLiveDeputy, deputyLedgerEntryForPermission, withSwarmDeputy } from "./broker-permission-deputy.js";
import { DeputyLedger } from "./deputy-ledger.js";
import { permissionWaitPatch } from "./broker-blocked-reply.js";
import { createInMemoryControlRuntime } from "./broker.js";
import { planNativeWorkSwarm } from "./broker-board-swarm.js";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";

const trust = `old scrollback\nAccessing workspace:\n /tmp/project\nQuick safety check: Is this a project you trust?\n ❯ No, exit\n   Yes, I trust this folder\n Enter to confirm · Esc to cancel`;
const tool = `Bash command\n rm -rf dist\nThis command requires approval\nDo you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again in this project\n   3. No\nEsc to cancel`;
const invocation = { id: "inv", targetAgentId: "agent", conversationId: "chn-test" } as InvocationRequest;
function harness(options: { reattach?: (request: { sessionId: string; projectRoot: string; text: string }) => Promise<PermissionReattachment>; localInvocation?: boolean; supervisor?: () => PermissionSupervisorVerdict; consultDeputy?: (input: DeputyConsultationInput) => Promise<DeputyPermissionDecision | null | undefined>; deputyTimeoutMs?: number } = {}) {
  const records = new Map<string, QuestionRecord>();
  const audits: Array<{ requestId: string; delivered: boolean; reason: string }> = [];
  const logs: PermissionDecisionLog[] = [];
  const states: string[] = [];
  const notifications: QuestionRecord[] = [];
  const lookups: string[] = [];
  let state = "running";
  const service = new BrokerPermissionService({
    operatorId: "operator", nodeId: "node", createId: () => "permission-1", record: async record => { assertValidCollaborationRecord(record); records.set(record.id, record); },
    read: id => records.get(id), requests: () => [...records.values()], flight: () => ({ id: "flt", state } as FlightRecord),
    localInvocation: () => options.localInvocation ?? true,
    supervisor: options.supervisor,
    consultDeputy: options.consultDeputy,
    deputyTimeoutMs: options.deputyTimeoutMs,
    log: entry => {
      logs.push(entry);
      if (entry.decision === "approved" || entry.decision === "denied") audits.push({ requestId: entry.requestId, delivered: entry.delivered !== false, reason: entry.reason });
    },
    reattach: async request => { lookups.push(request.sessionId); return options.reattach ? options.reattach(request) : { sessionOpen: false }; },
    transition: async (_, value) => { states.push(value); state = value; },
    notify: (_, record) => { notifications.push(record); }, sleep: async () => { await new Promise(resolve => setTimeout(resolve, 1)); },
  });
  return { service, records, states, notifications, lookups, audits, logs, cancel: () => { state = "cancelled"; } };
}
/** An open request as the previous runtime left it: durable record, no waiter. */
function orphan(h: ReturnType<typeof harness>, text: string, permissionRequest: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}, id = "permission-0"): QuestionRecord {
  const record: QuestionRecord = {
    id, kind: "question", state: "open", acceptanceState: "none", title: "Permission request", summary: text,
    createdById: "agent", askedById: "agent", ownerId: "operator", nextMoveOwnerId: "operator", conversationId: "chn-test",
    createdAt: 1, updatedAt: 1,
    metadata: { permissionRequest: { sessionId: "pane", projectRoot: "/tmp/project", nodeId: "node", invocationId: "inv", flightId: "flt",
      version: parseTmuxPermission(text, "/tmp/project")?.version ?? "v", decisions: ["project", "deny"], ...permissionRequest }, ...metadata },
  };
  assertValidCollaborationRecord(record);
  h.records.set(record.id, record);
  return record;
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 1));
  expect(predicate()).toBe(true);
}
afterEach(() => configureManagedPermissionHandler(undefined));
describe("managed permission lifecycle", () => {
  test("folder trust parks the flight, notifies once, sends keys to the same live pane and resumes composer readiness", async () => {
    const h = harness();
    configureManagedPermissionHandler((inv, prompt) => h.service.wait(inv, prompt));
    let pane = trust; let now = 0; const keys: string[][] = [];
    const wait = withManagedPermissionContext(invocation, () => waitForReadyComposer({
      sessionName: "pane-1", harnessLabel: "Claude", timeoutMs: 50, graceMs: 10, ceilingMs: 100,
      now: () => now, isAlive: () => true, captureTail: async () => pane, isReady: text => text === "ready",
      blockingDialog: text => parseTmuxPermission(text) ? "permission" : null,
      onBlockingDialog: text => waitForTmuxPermission({ sessionId: "pane-1", projectRoot: "/tmp/project", text,
        capture: async () => pane, alive: async () => true, send: async value => { keys.push(value); pane = "ready"; },
      }), sleep: async () => { now += 1; },
    }));
    await until(() => h.notifications.length === 1);
    const record = h.records.get("permission-1")!;
    expect(record).toMatchObject({ state: "open", nextMoveOwnerId: "operator", metadata: { permissionRequest: { sessionId: "pane-1", flightId: "flt", projectRoot: "/tmp/project" } } });
    expect(h.states).toEqual(["waiting"]);
    now = 60_000; // Human time does not consume the boot deadline.
    await h.service.decide(record.id, parseTmuxPermission(trust)!.version, "project");
    await wait;
    expect(keys).toEqual([["Down", "Enter"]]);
    expect(h.states).toEqual(["waiting", "running"]);
    expect(h.records.get(record.id)?.state).toBe("closed");
    await expect(h.service.decide(record.id, parseTmuxPermission(trust)!.version, "project")).rejects.toThrow("settled");
  });
  test.each(["once", "project", "deny"] as const)("tool %s is delivered exactly once", async decision => {
    const h = harness(); configureManagedPermissionHandler((inv, prompt) => h.service.wait(inv, prompt));
    let pane = tool; const sent: string[][] = [];
    const wait = withManagedPermissionContext(invocation, () => waitForTmuxPermission({ sessionId: "pane", projectRoot: "/tmp/project", text: tool,
      capture: async () => pane, alive: async () => true, send: async keys => { sent.push(keys); pane = "done"; },
    }));
    await until(() => h.notifications.length > 0);
    await h.service.decide("permission-1", parseTmuxPermission(tool)!.version, decision); await wait;
    expect(sent).toEqual([decision === "once" ? ["Enter"] : decision === "project" ? ["2"] : ["3"]]);
  });
  test("stale version and unsupported trust-once never write keys", async () => {
    const h = harness(); let sent = 0; let current = true;
    const wait = h.service.wait(invocation, { sessionId: "pane", projectRoot: "/tmp/project", text: trust, version: "v", decisions: ["project", "deny"],
      isCurrent: async () => current, answer: async () => { sent++; },
    });
    await until(() => h.notifications.length > 0);
    await expect(h.service.decide("permission-1", "stale", "project")).rejects.toThrow("changed");
    await expect(h.service.decide("permission-1", "v", "once")).rejects.toThrow("scope");
    expect(sent).toBe(0); current = false; await wait;
    expect(h.records.get("permission-1")?.answer).toBe("Prompt is no longer present");
  });
  test("ambiguous delivery fails the waiter and cannot replay", async () => {
    const h = harness(); let sent = 0;
    const wait = h.service.wait(invocation, { sessionId: "pane", projectRoot: "/p", text: "prompt", version: "v", decisions: ["once"],
      isCurrent: async () => true, answer: async () => { sent++; throw new Error("send failed"); },
    });
    const outcome = wait.catch(error => error.message);
    await until(() => h.notifications.length > 0);
    await expect(h.service.decide("permission-1", "v", "once")).rejects.toBeInstanceOf(PermissionDeliveryUnconfirmedError);
    expect(await outcome).toBe("send failed"); expect(sent).toBe(1);
    expect(h.records.get("permission-1")?.state).toBe("declined");
    await expect(h.service.decide("permission-1", "v", "once")).rejects.toThrow("settled");
  });
  test("ambiguous delivery cannot replay even when the close write also fails", async () => {
    const h = harness(); let sent = 0;
    const record = h.service["deps"].record;
    h.service["deps"].record = async (value: QuestionRecord) => {
      if (value.state === "declined") throw new Error("close persistence failed");
      return record(value);
    };
    const wait = h.service.wait(invocation, { sessionId: "pane", projectRoot: "/p", text: "prompt", version: "v", decisions: ["once"],
      isCurrent: async () => true, answer: async () => { sent++; throw new Error("send failed"); },
    });
    const outcome = wait.catch(error => error.message);
    await until(() => h.notifications.length > 0);
    await expect(h.service.decide("permission-1", "v", "once")).rejects.toBeInstanceOf(PermissionDeliveryUnconfirmedError);
    expect(await outcome).toBe("send failed");
    // The record is still open, but it carries the attempt mark; nothing may resend.
    expect(h.records.get("permission-1")?.state).toBe("open");
    await expect(h.service.decide("permission-1", "v", "once")).rejects.toThrow();
    expect(sent).toBe(1);
  });
  test("foreign session is not gated", async () => {
    expect(await waitForTmuxPermission({ sessionId: "foreign", projectRoot: "/p", text: trust,
      capture: async () => trust, alive: async () => true, send: async () => { throw new Error("must not send"); },
    })).toBe(false);
  });
  test("fingerprint ignores unrelated scrollback but binds selection and prompt", () => {
    expect(parseTmuxPermission(trust)?.version).toBe(parseTmuxPermission(`different history\n${trust}`)?.version);
    expect(parseTmuxPermission(trust.replace("/tmp/project", "/other"))?.version).not.toBe(parseTmuxPermission(trust)?.version);
    expect(parseTmuxPermission(trust)?.keys.once).toBeUndefined();
  });

  test("a generic tool prompt stays current across different capture histories", async () => {
    const dialog = " Tool use\n Creates an isolated worktree\n────────────────\n Entering worktree(/work/topic)\n permission-root relocation to /work/topic\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend\n──────────────── session ─";
    const first = `Reply with the PR link.\nEarlier output\n${dialog}`;
    const next = `Different capture boundary\n${dialog}`;
    const parsed = parseTmuxPermission(first)!;
    expect(parsed.text).not.toContain("Reply with");
    expect(parsed.text).toContain("Entering worktree(/work/topic)");
    expect(parsed.version).toBe(parseTmuxPermission(next)!.version);
    expect(parsed.version).not.toBe(parseTmuxPermission(next.replace("/work/topic", "/work/other"))!.version);
    const prompt = tmuxPermissionPrompt({ sessionId: "pane", projectRoot: "/work", text: first,
      alive: async () => true, capture: async () => next, send: async () => { throw new Error("must not send keys"); },
    })!;
    expect(await prompt.isCurrent()).toBe(true);
    expect(parseTmuxPermission(`${next}\n❯ `)).toBeNull();
  });

  test("a blinking tool status above the dialog cannot close and reopen its permission wait", async () => {
    const h = harness();
    const dialog = "Tool use\nEntering worktree(/work/topic)\nDo you want to proceed?\n ❯ 1. Yes\n   2. No\nEsc to cancel";
    let polls = 0;
    const prompt = tmuxPermissionPrompt({ sessionId: "pane", projectRoot: "/work", text: `⏺ Earlier tool\n${dialog}`,
      alive: async () => true,
      capture: async () => ++polls >= 8 ? "Ready" : `${polls % 2 ? " " : "⏺"} Earlier tool\n${dialog}`,
      send: async () => { throw new Error("must not answer the request"); },
    })!;
    await h.service.wait(invocation, prompt);
    // 7 blinking polls stay open; 2 consecutive non-dialog polls (8 and 9) confirm dismissal.
    expect(polls).toBe(9);
    expect(h.notifications).toHaveLength(1);
    expect(h.states).toEqual(["waiting", "running"]);
  });
});

test("cancelled flights never receive permission keys", async () => {
  const h = harness(); let sent = 0;
  const wait = h.service.wait(invocation, { sessionId: "pane", projectRoot: "/p", text: "prompt", version: "v", decisions: ["once"],
    isCurrent: async () => true, answer: async () => { sent++; },
  });
  const outcome = wait.catch(error => error.message);
  await until(() => h.notifications.length > 0); h.cancel();
  await expect(h.service.decide("permission-1", "v", "once")).rejects.toThrow("no longer active");
  expect(await outcome).toContain("no longer active"); expect(sent).toBe(0);
});

test("a stale tool dialog below a ready composer cannot be answered", () => {
  expect(parseTmuxPermission(`${tool}\n❯ `)).toBeNull();
  expect(parseTmuxPermission(`${trust}\n❯ `)).toBeNull();
});

test("a selection redraw is not a permission acknowledgement", async () => {
  configureManagedPermissionHandler(async (_, prompt) => {
    await prompt.answer("project");
  });
  let pane = trust; let capturesAfterSend = 0; let sent = false;
  await withManagedPermissionContext(invocation, () => waitForTmuxPermission({ sessionId: "pane", projectRoot: "/tmp/project", text: trust,
    alive: async () => true, capture: async () => {
      if (sent && ++capturesAfterSend > 1) pane = "ready";
      return pane;
    }, send: async () => { sent = true; pane = trust.replace("❯ No, exit", "  No, exit").replace("   Yes, I trust", " ❯ Yes, I trust"); },
  }));
  expect(capturesAfterSend).toBe(2);
});

test("a tool dialog with no known header keeps one version while the transcript above it redraws", () => {
  const rule = "─".repeat(60);
  const dashed = "╌".repeat(60);
  const dialog = [rule, " Tool use", " │ Creates an isolated worktree and switches the session into it", dashed,
    " Entering worktree(/tmp/project-topic)", dashed, "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel · Tab to amend"].join("\n");
  const pane = (mark: string) => [`${mark} Register copy, check attachments`, "  ⎿  $ cd /tmp/project-topic && bun run check", "", dialog,
    `${"─".repeat(30)} pane-title ─`].join("\n");
  const shown = parseTmuxPermission(pane("⏺"), "/tmp/project")!;
  // The progress mark blinks between captures; the prompt is the same prompt.
  expect(parseTmuxPermission(pane(" "), "/tmp/project")!.version).toBe(shown.version);
  expect(shown.text.startsWith(rule)).toBe(true);
  expect(shown.text.endsWith("Esc to cancel")).toBe(true);
  expect(parseTmuxPermission(shown.text, "/tmp/project")).toEqual(shown);
  expect(shown.keys).toEqual({ once: ["Enter"], deny: ["2"] });
});

test("a known header keeps the version it always had", () => {
  expect(parseTmuxPermission(`${"─".repeat(60)}\n${tool}`)?.version).toBe(parseTmuxPermission(tool)?.version);
});

test("old folder trust history does not hide the current tool permission", () => {
  expect(parseTmuxPermission(`${trust}\n${tool}`)).toEqual(parseTmuxPermission(tool));
});

describe("requests that outlive their waiter", () => {
  function pane(text: string) {
    const state = { text, sent: [] as string[][] };
    const bind = (shown = state.text) => tmuxPermissionPrompt({ sessionId: "pane", projectRoot: "/tmp/project", text: shown,
      capture: async () => state.text, alive: async () => true, send: async keys => { state.sent.push(keys); state.text = "ready"; },
    });
    return { state, reattach: async (): Promise<PermissionReattachment> => {
      const prompt = bind();
      return prompt ? { prompt, sessionOpen: true } : { sessionOpen: true };
    } };
  }

  test("a restart rebinds the request to the prompt its session still shows, and the answer reaches that pane", async () => {
    const live = pane(trust); const h = harness({ reattach: live.reattach });
    // The flight ended with the old runtime. The session is still waiting on its prompt.
    h.cancel();
    const record = orphan(h, parseTmuxPermission(trust, "/tmp/project")!.text);
    expect(await h.service.reconcile()).toEqual({ adopted: [record.id], closed: [], failed: [] });
    expect(h.records.get(record.id)?.state).toBe("open");
    await h.service.decide(record.id, parseTmuxPermission(trust)!.version, "project");
    expect(live.state.sent).toEqual([["Down", "Enter"]]);
    expect(h.records.get(record.id)).toMatchObject({ state: "closed", answer: "project" });
    expect(h.states).toEqual([]);
  });

  test("decide rebinds by itself when no sweep has run yet", async () => {
    const live = pane(tool); const h = harness({ reattach: live.reattach });
    h.cancel();
    const record = orphan(h, parseTmuxPermission(tool, "/tmp/project")!.text, { decisions: ["once", "project", "deny"] });
    await h.service.decide(record.id, parseTmuxPermission(tool)!.version, "deny");
    expect(live.state.sent).toEqual([["3"]]);
    expect(h.records.get(record.id)?.answer).toBe("deny");
  });

  test("a request nothing can answer is settled with the reason", async () => {
    const h = harness();
    // A record from before the node stamp, whose invocation this runtime ran.
    const record = orphan(h, trust, { nodeId: undefined });
    expect(await h.service.reconcile()).toEqual({ adopted: [], closed: [record.id], failed: [] });
    expect(h.records.get(record.id)).toMatchObject({ state: "declined", answer: "Nothing is waiting on this request any more." });
    await expect(h.service.decide(record.id, "v", "project")).rejects.toBeInstanceOf(PermissionRequestEndedError);
  });

  test("an open session that no longer shows the prompt ends the request and says the session is open", async () => {
    const h = harness({ reattach: async () => ({ sessionOpen: true }) });
    const record = orphan(h, trust);
    const error = await h.service.decide(record.id, "v", "project").catch(value => value);
    expect(error).toBeInstanceOf(PermissionRequestEndedError);
    expect(error).toMatchObject({ sessionOpen: true, message: "The session no longer shows this prompt." });
    expect(h.records.get(record.id)?.state).toBe("declined");
  });

  test("a rebound prompt answered in the terminal closes its request", async () => {
    const live = pane(trust); const h = harness({ reattach: live.reattach });
    const record = orphan(h, parseTmuxPermission(trust, "/tmp/project")!.text);
    await h.service.reconcile();
    live.state.text = "ready";
    await until(() => h.records.get(record.id)?.state === "closed");
    expect(h.records.get(record.id)?.answer).toBe("Prompt is no longer present");
    expect(live.state.sent).toEqual([]);
  });

  test("a moved cursor keeps the request, at the version shown now", async () => {
    const moved = trust.replace("❯ No, exit", "  No, exit").replace("   Yes, I trust", " ❯ Yes, I trust");
    const live = pane(moved); const h = harness({ reattach: live.reattach });
    const record = orphan(h, parseTmuxPermission(trust, "/tmp/project")!.text);
    await h.service.reconcile();
    const version = parseTmuxPermission(moved)!.version;
    expect(h.records.get(record.id)?.metadata?.permissionRequest).toMatchObject({ version, nodeId: "node", invocationId: "inv" });
    await expect(h.service.decide(record.id, parseTmuxPermission(trust)!.version, "project")).rejects.toThrow("changed");
    await h.service.decide(record.id, version, "project");
    expect(live.state.sent).toEqual([["Enter"]]);
  });

  test("an attempted decision is settled, never rebound and sent again", async () => {
    const live = pane(trust); const h = harness({ reattach: live.reattach });
    const record = orphan(h, trust, {}, { permissionActuation: { decision: "project", at: 1, status: "attempt" } });
    expect(await h.service.reconcile()).toEqual({ adopted: [], closed: [record.id], failed: [] });
    expect(h.lookups).toEqual([]); expect(live.state.sent).toEqual([]);
    expect(h.records.get(record.id)?.answer).toBe("A decision may already have been sent. Check the session.");
  });

  test("another host's request is never looked up or settled here", async () => {
    const h = harness({ localInvocation: false });
    const remote = orphan(h, trust, { nodeId: "other" });
    expect(await h.service.reconcile()).toEqual({ adopted: [], closed: [], failed: [] });
    await expect(h.service.decide(remote.id, "v", "project")).rejects.toThrow("another host");
    // Records from before the node stamp are placed by their invocation.
    const legacy = orphan(h, trust, { nodeId: undefined }, {}, "permission-legacy");
    expect(await h.service.reconcile()).toEqual({ adopted: [], closed: [], failed: [] });
    expect(h.lookups).toEqual([]);
    expect([h.records.get(remote.id)?.state, h.records.get(legacy.id)?.state]).toEqual(["open", "open"]);
  });

  test("a failed lookup leaves the request open for the next pass", async () => {
    const h = harness({ reattach: async () => { throw new Error("tmux timed out"); } });
    const record = orphan(h, trust);
    expect(await h.service.reconcile()).toEqual({ adopted: [], closed: [], failed: [record.id] });
    expect(h.records.get(record.id)?.state).toBe("open");
    await expect(h.service.decide(record.id, "v", "project")).rejects.toThrow("tmux timed out");
  });

  test("the operator can dismiss a request whose lookup keeps failing, and nothing is sent", async () => {
    const h = harness({ reattach: async () => { throw new Error("tmux timed out"); } });
    const record = orphan(h, trust);
    await h.service.reconcile();
    await h.service.dismiss(record.id);
    expect(h.records.get(record.id)).toMatchObject({ state: "declined", answer: "Dismissed by the operator", answeredById: "operator" });
    expect(h.lookups).toEqual(["pane"]);
    await expect(h.service.decide(record.id, "v", "project")).rejects.toBeInstanceOf(PermissionRequestEndedError);
    await expect(h.service.dismiss(record.id)).rejects.toBeInstanceOf(PermissionRequestEndedError);
  });

  test("another host's request can be dismissed here, without a lookup", async () => {
    const h = harness({ localInvocation: false });
    const remote = orphan(h, trust, { nodeId: "other" });
    await h.service.dismiss(remote.id);
    expect(h.records.get(remote.id)?.state).toBe("declined");
    expect(h.lookups).toEqual([]);
  });

  test("a request its session still waits on is answered, not dismissed", async () => {
    const live = pane(trust); const h = harness({ reattach: live.reattach });
    const record = orphan(h, parseTmuxPermission(trust, "/tmp/project")!.text);
    await h.service.reconcile();
    await expect(h.service.dismiss(record.id)).rejects.toThrow("still waiting");
    expect(h.records.get(record.id)?.state).toBe("open");
    await h.service.decide(record.id, parseTmuxPermission(trust)!.version, "project");
    expect(live.state.sent).toEqual([["Down", "Enter"]]);
  });

  test("an agent's question to the operator can be dismissed; a request to someone else cannot", async () => {
    const h = harness();
    const question = (id: string, ownerId: string): QuestionRecord => {
      const record: QuestionRecord = {
        id, kind: "question", state: "open", acceptanceState: "none", title: "Which branch?", summary: "Which branch?",
        createdById: "agent", askedById: "agent", ownerId, nextMoveOwnerId: ownerId, conversationId: "chn-test",
        createdAt: 1, updatedAt: 1, metadata: { operatorNeedMessageId: "msg-1", requestKind: "question" },
      };
      assertValidCollaborationRecord(record);
      h.records.set(id, record);
      return record;
    };
    const asked = question("operator-question:msg-1", "operator");
    await h.service.dismiss(asked.id);
    expect(h.records.get(asked.id)).toMatchObject({ state: "declined", answer: "Dismissed by the operator" });
    const other = question("question-2", "agent-2");
    await expect(h.service.dismiss(other.id)).rejects.toThrow("Only requests to the operator");
    expect(h.records.get(other.id)?.state).toBe("open");
    await expect(h.service.dismiss("missing")).rejects.toBeInstanceOf(PermissionRequestEndedError);
  });

  test("a recorded prompt matches its pane without the cursor", () => {
    for (const text of [trust, tool]) {
      const shown = parseTmuxPermission(text, "/tmp/project")!;
      expect(parseTmuxPermission(shown.text, "/tmp/project")).toEqual(shown);
    }
    const moved = trust.replace("❯ No, exit", "  No, exit").replace("   Yes, I trust", " ❯ Yes, I trust");
    expect(parseTmuxPermission(moved)!.identity).toBe(parseTmuxPermission(trust)!.identity);
    expect(parseTmuxPermission(moved)!.version).not.toBe(parseTmuxPermission(trust)!.version);
  });
});

test("native raise stores the resolved conversation without replacing the harness session id", async () => {
  let captured: QuestionRecord | undefined;
  const service = new BrokerPermissionService({
    operatorId: "operator", nodeId: "node", createId: () => "permission-native",
    conversationForSession: sessionId => sessionId === "native-session" ? "chat-one" : null,
    record: async record => { captured = record; }, read: () => captured, requests: () => [],
    flight: () => undefined, localInvocation: () => false, reattach: async () => ({ sessionOpen: false }),
    transition: async () => undefined, notify: () => {},
  });
  await service.raise({
    actorId: "native:claude:native-session", native: { harness: "claude" },
    prompt: { sessionId: "native-session", projectRoot: "/workspace/project", text: "Use EnterWorktree", version: "v1", decisions: ["once", "deny"], isCurrent: async () => true, answer: async () => {} },
  });
  expect(captured?.conversationId).toBe("chat-one");
  expect(captured?.metadata?.permissionRequest).toMatchObject({ sessionId: "native-session" });
});

describe("permission supervisor lifecycle", () => {
  const approve: PermissionSupervisorVerdict = { act: "continue", reason: "workspace continues workspace", risk: "workspace", grant: "project:/work/app" };

  test("approves once, skips operator notification, and records its authority", async () => {
    const h = harness({ supervisor: () => approve });
    const answers: string[] = [];
    await h.service.wait(invocation, {
      sessionId: "pane", projectRoot: "/work/app", text: "bun test", version: "v", decisions: ["once", "deny"],
      isCurrent: async () => true, answer: async decision => { answers.push(decision); },
    });
    expect(answers).toEqual(["once"]);
    expect(h.notifications).toHaveLength(0);
    expect(h.states).toEqual(["running"]);
    expect(h.audits).toEqual([{ requestId: "permission-1", delivered: true, reason: approve.reason }]);
    expect(h.records.get("permission-1")).toMatchObject({
      state: "closed", answer: "once", answeredById: "permission-supervisor",
      metadata: { permissionActuation: {
        status: "attempt", initiatedBy: "permission-supervisor", reason: approve.reason, grant: approve.grant, risk: "workspace",
      } },
    });
  });

  test("a supervisor notify verdict follows the existing operator path", async () => {
    const h = harness({ supervisor: () => ({ ...approve, act: "notify", reason: "workspace does not auto-continue network", risk: "network" }) });
    const answers: string[] = [];
    const waiting = h.service.wait(invocation, {
      sessionId: "pane", projectRoot: "/work/app", text: "curl https://example.com", version: "v", decisions: ["once", "deny"],
      isCurrent: async () => true, answer: async decision => { answers.push(decision); },
    });
    await until(() => h.notifications.length === 1);
    expect(answers).toEqual([]);
    expect(h.states).toEqual(["waiting"]);
    await h.service.decide("permission-1", "v", "once");
    await waiting;
    expect(answers).toEqual(["once"]);
    expect(h.records.get("permission-1")?.answeredById).toBe("operator");
  });

  test("an edit approval never chooses the session-wide allow option", async () => {
    const h = harness({ supervisor: () => approve });
    const edit = "Edit file\n src/app.ts\nDo you want to proceed?\n ❯ 1. Yes\n   2. Yes, allow all edits during this session\n   3. No\nEsc to cancel";
    let pane = edit;
    const sent: string[][] = [];
    const prompt = tmuxPermissionPrompt({
      sessionId: "pane", projectRoot: "/work/app", text: edit,
      capture: async () => pane, alive: async () => true,
      send: async keys => { sent.push(keys); pane = "ready"; },
    })!;
    expect(prompt.decisions).toEqual(["once", "deny"]);
    await h.service.wait(invocation, prompt);
    expect(sent).toEqual([["Enter"]]);
  });

  test("a typographic apostrophe does not turn a persistent Edit choice into once", async () => {
    const h = harness({ supervisor: () => approve });
    const edit = "Edit file\n src/app.ts\nDo you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don’t ask again in this project\n   3. No\nEsc to cancel";
    let pane = edit;
    const sent: string[][] = [];
    const prompt = tmuxPermissionPrompt({
      sessionId: "pane", projectRoot: "/work/app", text: edit,
      capture: async () => pane, alive: async () => true,
      send: async keys => { sent.push(keys); pane = "ready"; },
    })!;
    expect(prompt.decisions).toEqual(["once", "project", "deny"]);
    await h.service.wait(invocation, prompt);
    expect(sent).toEqual([["Enter"]]);
  });

  test("an unrecognized Yes option is not a one-time choice", () => {
    const ambiguous = "Edit file\n src/app.ts\nDo you want to proceed?\n ❯ 1. Yes, whenever you feel like it\n   2. No\nEsc to cancel";
    expect(parseTmuxPermission(ambiguous, "/work/app")).toBeNull();
  });

  test("a tmux prompt becomes stale when its working directory changes", async () => {
    let cwd = "/work/app";
    const prompt = tmuxPermissionPrompt({
      sessionId: "pane", projectRoot: "/work/app", cwd, currentCwd: async () => cwd, text: tool,
      capture: async () => tool, alive: async () => true, send: async () => {},
    })!;
    expect(await prompt.isCurrent()).toBe(true);
    cwd = "/work/outside";
    expect(await prompt.isCurrent()).toBe(false);
  });

  test("a cwd change during the final capture blocks key delivery", async () => {
    const h = harness({ supervisor: () => approve });
    let cwd = "/work/app";
    let captures = 0;
    let sent = 0;
    const prompt = tmuxPermissionPrompt({
      sessionId: "pane", projectRoot: "/work/app", cwd, currentCwd: async () => cwd, text: tool,
      capture: async () => { captures++; if (captures === 2) cwd = "/work/outside"; return tool; },
      alive: async () => true, send: async () => { sent++; },
    })!;
    const waiting = h.service.wait(invocation, prompt);
    await expect(waiting).rejects.toThrow("Permission prompt changed before key delivery");
    expect(sent).toBe(0);
    expect(h.notifications).toHaveLength(1);
  });

  test("an ambiguous automatic delivery notifies the operator and cannot be replayed", async () => {
    const h = harness({ supervisor: () => approve });
    let answers = 0;
    const waiting = h.service.wait(invocation, {
      sessionId: "pane", projectRoot: "/work/app", text: "bun test", version: "v", decisions: ["once", "deny"],
      isCurrent: async () => true, answer: async () => { answers++; throw new Error("send failed"); },
    });
    await expect(waiting).rejects.toBeInstanceOf(PermissionDeliveryUnconfirmedError);
    expect(answers).toBe(1);
    expect(h.audits).toEqual([{ requestId: "permission-1", delivered: false, reason: approve.reason }]);
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]?.state).toBe("declined");
    expect(h.records.get("permission-1")).toMatchObject({
      state: "declined", answeredById: "permission-supervisor",
      metadata: { permissionActuation: { status: "attempt", initiatedBy: "permission-supervisor" } },
    });
    await expect(h.service.decide("permission-1", "v", "once")).rejects.toThrow("settled");
  });

  test("an operator decision already in flight wins over the supervisor", async () => {
    const h = harness({ supervisor: () => approve });
    const record = h.service["deps"].record;
    let releaseRecord!: () => void;
    const recordGate = new Promise<void>(resolve => { releaseRecord = resolve; });
    let deferred = false;
    h.service["deps"].record = async value => {
      await record(value);
      if (value.state === "open" && !value.metadata?.permissionActuation && !deferred) {
        deferred = true;
        await recordGate;
      }
    };
    let releaseAnswer!: () => void;
    const answerGate = new Promise<void>(resolve => { releaseAnswer = resolve; });
    let markAnswerStarted!: () => void;
    const answerStarted = new Promise<void>(resolve => { markAnswerStarted = resolve; });
    const answers: string[] = [];
    const waiting = h.service.wait(invocation, {
      sessionId: "pane", projectRoot: "/work/app", text: "bun test", version: "v", decisions: ["once", "deny"],
      isCurrent: async () => true,
      answer: async decision => { answers.push(decision); markAnswerStarted(); await answerGate; },
    });
    await until(() => h.records.has("permission-1"));
    const operator = h.service.decide("permission-1", "v", "once");
    await answerStarted;
    releaseRecord();
    await new Promise(resolve => setTimeout(resolve, 5));
    releaseAnswer();
    await Promise.all([operator, waiting]);
    expect(answers).toEqual(["once"]);
    expect(h.notifications).toHaveLength(0);
    expect(h.states).toEqual(["running"]);
    expect(h.records.get("permission-1")).toMatchObject({ state: "closed", answeredById: "operator" });
  });

  test("an operator decision preserves the request's root actor", async () => {
    const h = harness();
    const parent = { actorId: "agent", rootActorId: "agent", source: "unverified" as const };
    const waiting = h.service.wait({ ...invocation, metadata: { attribution: parent } }, {
      sessionId: "pane", projectRoot: "/work/app", text: "bun test", version: "v", decisions: ["once", "deny"],
      isCurrent: async () => true, answer: async () => {},
    });
    await until(() => h.notifications.length === 1);
    await h.service.decide("permission-1", "v", "once", undefined, { actorId: "operator", rootActorId: "operator", source: "local-admin" });
    await waiting;
    expect(h.records.get("permission-1")?.metadata?.permissionActuation).toMatchObject({
      attribution: { actorId: "operator", rootActorId: "agent", source: "local-admin" },
    });
  });

  test("an approval under a chain grant is answered for by the operator who made the grant", async () => {
    const h = harness({ supervisor: () => ({
      act: "continue", level: "workspace", reason: "workspace continues workspace", risk: "workspace", grant: "chain:chain-1",
      chain: { id: "chain-1", grantedBy: "art", path: ["lead", "builder"] },
    }) });
    const parent = { actorId: "lead", rootActorId: "lead", source: "unverified" as const };
    await h.service.wait({ ...invocation, metadata: { attribution: parent } }, {
      sessionId: "pane", projectRoot: "/work/app", text: "bun test", version: "v", decisions: ["once", "deny"],
      isCurrent: async () => true, answer: async () => {},
    });
    const metadata = h.records.get("permission-1")?.metadata;
    expect(metadata?.permissionActuation).toMatchObject({
      via: "watcher", grant: "chain:chain-1", grantedBy: "art", chain: ["lead", "builder"],
      attribution: { actorId: "permission-supervisor", rootActorId: "art", source: "system" },
    });
    expect(metadata?.permissionVerdict).toMatchObject({ grant: "chain:chain-1", grantedBy: "art", chain: "lead > builder" });
  });

  test("an operator decision records the surface that answered it", async () => {
    const h = harness();
    const waiting = h.service.wait(invocation, {
      sessionId: "pane", projectRoot: "/work/app", text: "bun test", version: "v", decisions: ["once", "deny"],
      isCurrent: async () => true, answer: async () => {},
    });
    await until(() => h.notifications.length === 1);
    await h.service.decide("permission-1", "v", "once", undefined, { actorId: "operator", rootActorId: "operator", source: "local-admin" }, "ios");
    await waiting;
    expect(h.records.get("permission-1")?.metadata?.permissionActuation).toMatchObject({
      via: "ios", attribution: { source: "local-admin" },
    });
  });

  test("a surface name is accepted only from the known list, and never as the watcher", () => {
    expect(permissionAnswerVia("mac-companion")).toBe("mac-companion");
    expect(permissionAnswerVia("web")).toBe("web");
    expect(permissionAnswerVia("watcher")).toBeUndefined();
    expect(permissionAnswerVia("deputy")).toBeUndefined();
    expect(permissionAnswerVia("phone")).toBeUndefined();
    expect(permissionAnswerVia(3)).toBeUndefined();
  });
});

describe("the decision record", () => {
  const prompt = (answers: string[] = [], current = { value: true }) => ({
    sessionId: "pane", projectRoot: "/work/app", text: "bun test", version: "v", decisions: ["once", "deny"] as Array<"once" | "deny">,
    isCurrent: async () => current.value, answer: async (decision: string) => { answers.push(decision); },
  });
  const ask: PermissionSupervisorVerdict = { act: "notify", reason: "ask rule Bash(git push:*)", risk: "publish", grant: "project:/work/app", rule: "Bash(git push:*)", list: "ask", ruleScope: "policy" };
  const deny: PermissionSupervisorVerdict = { act: "deny", reason: "deny rule Bash(rm -rf:*)", risk: "destructive", grant: "project:/work/app", rule: "Bash(rm -rf:*)", list: "deny", ruleScope: "policy" };
  const decisions = (h: ReturnType<typeof harness>) => h.logs.map(entry => entry.decision);

  test("an ask, then the operator's answer, each write a line with the rule and the surface", async () => {
    const h = harness({ supervisor: () => ask });
    const answers: string[] = [];
    const waiting = h.service.wait(invocation, prompt(answers));
    await until(() => h.notifications.length === 1);
    expect(h.logs[0]).toMatchObject({ decision: "asked", requestId: "permission-1", verdict: { rule: "Bash(git push:*)", list: "ask" } });
    expect(h.records.get("permission-1")?.metadata?.permissionVerdict).toMatchObject({ rule: "Bash(git push:*)", list: "ask" });
    await h.service.decide("permission-1", "v", "once", undefined, undefined, "ios");
    await waiting;
    expect(answers).toEqual(["once"]);
    expect(decisions(h)).toEqual(["asked", "answered"]);
    expect(h.logs[1]).toMatchObject({ answer: "once", via: "ios", delivered: true });
  });

  test("a watcher that throws holds the call for the operator, with a record and a card, and never approves", async () => {
    const h = harness({ supervisor: () => { throw new Error("policy file unreadable"); } });
    const answers: string[] = [];
    const waiting = h.service.wait(invocation, prompt(answers));
    await until(() => h.notifications.length === 1);
    expect(answers).toEqual([]);
    expect(h.records.get("permission-1")).toMatchObject({ state: "open", metadata: { permissionVerdict: { act: "notify", reason: "watcher error" } } });
    expect(h.logs[0]).toMatchObject({ decision: "asked", reason: "watcher error" });
    await h.service.decide("permission-1", "v", "deny", undefined, undefined, "ios");
    await waiting;
    expect(answers).toEqual(["deny"]);
  });

  test("a deny rule answers no itself and writes a denied line", async () => {
    const h = harness({ supervisor: () => deny });
    const answers: string[] = [];
    await h.service.wait(invocation, prompt(answers));
    expect(answers).toEqual(["deny"]);
    expect(h.notifications).toHaveLength(0);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatchObject({ decision: "denied", answer: "deny", via: "watcher", delivered: true, verdict: { rule: "Bash(rm -rf:*)" } });
  });

  test("a deny rule asks the operator when the harness offers no deny", async () => {
    const h = harness({ supervisor: () => deny });
    const current = { value: true };
    const waiting = h.service.wait(invocation, { ...prompt([], current), decisions: ["once"] });
    await until(() => h.notifications.length === 1);
    current.value = false;
    await waiting;
    expect(decisions(h)).toEqual(["asked", "closed"]);
  });

  test("an automatic approval writes one approved line", async () => {
    const approve: PermissionSupervisorVerdict = { act: "continue", reason: "workspace continues workspace", risk: "workspace", grant: "project:/work/app", rule: "Bash(bun test:*)", list: "allow" };
    const h = harness({ supervisor: () => approve });
    await h.service.wait(invocation, prompt());
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatchObject({ decision: "approved", answer: "once", via: "watcher", verdict: { rule: "Bash(bun test:*)" } });
  });

  test("a prompt that goes away writes a closed line", async () => {
    const h = harness({ supervisor: () => ask });
    const current = { value: true };
    const waiting = h.service.wait(invocation, prompt([], current));
    await until(() => h.notifications.length === 1);
    current.value = false;
    await waiting;
    expect(decisions(h)).toEqual(["asked", "closed"]);
    expect(h.logs[1]?.reason).toBe("Prompt is no longer present");
  });

  test("a raised request that its session withdraws writes asked then closed; a dismissal writes closed", async () => {
    const h = harness();
    const id = await h.service.raise({ actorId: "native:claude:s", native: { harness: "claude" }, verdict: ask, prompt: prompt() });
    await h.service.withdraw(id, "The session stopped waiting.");
    expect(decisions(h)).toEqual(["asked", "closed"]);
    expect(h.logs[0]?.record.metadata?.permissionVerdict).toMatchObject({ rule: "Bash(git push:*)" });
    expect(h.logs[1]).toMatchObject({ reason: "The session stopped waiting." });

    const other = harness();
    orphan(other, "stale", {}, {}, "permission-9");
    await other.service.dismiss("permission-9");
    expect(decisions(other)).toEqual(["closed"]);
    expect(other.logs[0]?.reason).toBe("Dismissed by the operator");
  });

  test("a log that throws never blocks a decision", async () => {
    const records = new Map<string, QuestionRecord>();
    const service = new BrokerPermissionService({
      operatorId: "operator", nodeId: "node", createId: () => "permission-1", record: async record => { records.set(record.id, record); },
      read: id => records.get(id), requests: () => [...records.values()], flight: () => ({ id: "flt", state: "running" } as FlightRecord),
      localInvocation: () => true, supervisor: () => ({ act: "continue", reason: "ok", risk: "workspace", grant: "g" }),
      log: () => { throw new Error("disk full"); },
      reattach: async () => ({ sessionOpen: false }), transition: async () => {}, notify: () => {}, sleep: async () => {},
    });
    const answers: string[] = [];
    await service.wait(invocation, prompt(answers));
    expect(answers).toEqual(["once"]);
  });

  test("a delayed raised request exposes autoApplyAt and auto-allows after the grace window", async () => {
    const h = harness();
    const answers: string[] = [];
    const approve: PermissionSupervisorVerdict = { act: "continue", reason: "turbo auto", risk: "workspace", grant: "mode:auto", rule: "mode:auto", list: "mode" };
    const classifier = { verdict: "reviewable" as const, confidence: 0.85, reason: "first time running curl in this repo", model: "jev-latest", latencyMs: 120 };
    const id = await h.service.raise({
      actorId: "native:claude:s",
      native: { harness: "claude", tool: "Bash" },
      verdict: approve,
      autoApplyDelayMs: 40,
      autoApplyVerdict: approve,
      classifier,
      prompt: prompt(answers),
    });
    const open = h.records.get(id)!;
    expect(open.state).toBe("open");
    const req = open.metadata?.permissionRequest as Record<string, unknown>;
    expect(typeof req.autoApplyAt).toBe("number");
    expect(req.classifier).toEqual(classifier);
    expect(h.logs).toEqual([]);
    expect(answers).toEqual([]);
    await until(() => h.records.get(id)?.state === "closed");
    expect(answers).toEqual(["once"]);
    expect(h.logs.some((l) => l.decision === "approved" && l.via === "watcher")).toBe(true);
  });

  test("hold cancels a pending auto-apply timer and marks the request heldByOperator", async () => {
    const h = harness();
    const answers: string[] = [];
    const approve: PermissionSupervisorVerdict = { act: "continue", reason: "turbo auto", risk: "workspace", grant: "mode:auto", rule: "mode:auto", list: "mode" };
    const id = await h.service.raise({
      actorId: "native:claude:s",
      native: { harness: "claude", tool: "Bash" },
      verdict: approve,
      autoApplyDelayMs: 60,
      autoApplyVerdict: approve,
      prompt: prompt(answers),
    });
    const version = (h.records.get(id)!.metadata!.permissionRequest as { version: string }).version;
    const beforeHold = h.records.get(id)!;
    expect(h.service.alertState(id)).toBe("automatic");
    const held = await h.service.hold(id, version);
    expect(h.service.alertState(id)).toBe("held");
    expect(held.held).toBe(true);
    const persisted = h.records.get(id)!;
    // A delayed record write must not let the grace timer ring the phone.
    h.records.set(id, beforeHold);
    expect(h.service.alertState(id)).toBe("held");
    h.records.set(id, persisted);
    const afterHold = persisted.metadata!.permissionRequest as Record<string, unknown>;
    expect(afterHold.autoApplyAt).toBeUndefined();
    expect(afterHold.heldByOperator).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(answers).toEqual([]);
    expect(h.records.get(id)?.state).toBe("open");
    await h.service.decide(id, version, "deny");
    expect(h.service.alertState(id)).toBe("closed");
    expect(answers).toEqual(["deny"]);
  });

  test("an operator denial before the grace window expires cancels the auto-apply timer", async () => {
    const h = harness();
    const answers: string[] = [];
    const approve: PermissionSupervisorVerdict = { act: "continue", reason: "turbo auto", risk: "workspace", grant: "mode:auto", rule: "mode:auto", list: "mode" };
    const id = await h.service.raise({
      actorId: "native:claude:s",
      native: { harness: "claude", tool: "Bash" },
      verdict: approve,
      autoApplyDelayMs: 60,
      autoApplyVerdict: approve,
      prompt: prompt(answers),
    });
    const version = (h.records.get(id)!.metadata!.permissionRequest as { version: string }).version;
    await h.service.decide(id, version, "deny");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(answers).toEqual(["deny"]);
  });

  test("hold rejects when a decision is already in flight and does not overwrite actuation metadata", async () => {
    const h = harness();
    const answers: string[] = [];
    let releaseAnswer!: () => void;
    const answerGate = new Promise<void>((resolve) => { releaseAnswer = resolve; });
    const approve: PermissionSupervisorVerdict = { act: "continue", reason: "turbo auto", risk: "workspace", grant: "mode:auto", rule: "mode:auto", list: "mode" };
    const basePrompt = prompt(answers);
    const id = await h.service.raise({
      actorId: "native:claude:s",
      native: { harness: "claude", tool: "Bash" },
      verdict: approve,
      autoApplyDelayMs: 60_000,
      autoApplyVerdict: approve,
      prompt: {
        ...basePrompt,
        answer: async (decision) => {
          answers.push(decision);
          await answerGate;
        },
      },
    });
    const version = (h.records.get(id)!.metadata!.permissionRequest as { version: string }).version;
    const deciding = h.service.decide(id, version, "once", approve);
    await until(() => Boolean(h.records.get(id)?.metadata?.permissionActuation));
    expect(h.service.alertState(id)).toBe("closed");
    await expect(h.service.hold(id, version)).rejects.toThrow("already being answered");
    expect((h.records.get(id)?.metadata?.permissionRequest as Record<string, unknown> | undefined)?.heldByOperator).toBeUndefined();
    expect(h.records.get(id)?.metadata?.permissionActuation).toBeDefined();
    releaseAnswer();
    await deciding;
    expect(answers).toEqual(["once"]);
    expect(h.records.get(id)?.state).toBe("closed");
  });

  test("a delayed countdown does not auto-apply if authorization is revoked before expiry", async () => {
    const h = harness();
    const answers: string[] = [];
    let stillAuthorized = true;
    const approve: PermissionSupervisorVerdict = { act: "continue", reason: "turbo auto", risk: "workspace", grant: "mode:auto", rule: "mode:auto", list: "mode" };
    const id = await h.service.raise({
      actorId: "native:claude:s",
      native: { harness: "claude", tool: "Bash" },
      verdict: approve,
      autoApplyDelayMs: 50,
      autoApplyVerdict: approve,
      canAutoApply: () => stillAuthorized,
      prompt: prompt(answers),
    });
    expect(h.service.alertState(id)).toBe("automatic");
    expect(h.logs).toEqual([]);
    stillAuthorized = false;
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(answers).toEqual([]);
    expect(h.records.get(id)?.state).toBe("open");
    expect(h.logs.map(entry => entry.decision)).toEqual(["asked"]);
    expect(h.service.alertState(id)).toEqual({ version: (h.records.get(id)!.metadata!.permissionRequest as { version: string }).version });
    expect((h.records.get(id)?.metadata?.permissionRequest as Record<string, unknown> | undefined)?.autoApplyAt).toBeUndefined();
  });

  test("deputized swarm orchestrator settles eligible unknown asks once without interrupting the operator and records via deputy", async () => {
    const unknownVerdict: PermissionSupervisorVerdict = {
      act: "notify",
      reason: "workspace does not auto-continue unknown",
      risk: "unknown",
      grant: "project:/work/app",
    };
    const consulted: string[] = [];
    const h = harness({
      supervisor: () => unknownVerdict,
      consultDeputy: async ({ deputyId, record }) => {
        consulted.push(`${deputyId}:${record.nextMoveOwnerId}`);
        return { decision: "once", reason: "verified local python fixture check inside assigned worktree" };
      },
    });
    const answers: string[] = [];
    const deputizedInvocation = {
      ...invocation,
      metadata: { swarmAuthority: "deputized", leadAgentId: "proto-orchestrator" },
    } as InvocationRequest;
    await h.service.wait(deputizedInvocation, {
      ...prompt(answers),
      decisions: ["once", "project", "deny"] as Array<"once" | "deny">,
    });

    expect(consulted).toEqual(["proto-orchestrator:proto-orchestrator"]);
    expect(answers).toEqual(["once"]);
    expect(h.notifications).toHaveLength(0);
    expect(h.records.get("permission-1")).toMatchObject({
      state: "closed",
      answer: "once",
      answeredById: "proto-orchestrator",
      metadata: {
        permissionActuation: {
          via: "deputy",
          initiatedBy: "proto-orchestrator",
          reason: "verified local python fixture check inside assigned worktree",
        },
      },
    });
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatchObject({
      decision: "approved",
      answer: "once",
      via: "deputy",
      deputyId: "proto-orchestrator",
      reason: "verified local python fixture check inside assigned worktree",
    });
  });

  test("the planned lead receives one exact-session consult and ambiguous or unavailable replies escalate", async () => {
    const runtime = createInMemoryControlRuntime({
      actors: { lead: { id: "lead", kind: "session", displayName: "Lead" } },
      endpoints: { ep: { id: "ep", agentId: "lead", nodeId: "node", sessionId: "lead-session",
        state: "idle", transport: "codex_app_server", harness: "codex" } },
    });
    const { response, entries } = planNativeWorkSwarm({
      title: "Review", deputizeLead: true, tasks: [{ key: "code", title: "Code" }],
    }, { actorId: "lead", now: 1, existingRecords: {} });
    for (const entry of entries) {
      if (entry.kind === "collaboration.record") await runtime.upsertCollaboration(entry.record);
    }
    const task = { ...invocation, collaborationRecordId: response.tasks[0].workId };
    expect(withSwarmDeputy({ ...task, targetAgentId: "lead" }, runtime, "operator").metadata).toBeUndefined();
    expect(withSwarmDeputy({ ...task, metadata: { swarmDeputyId: "explicit" } }, runtime, "operator").metadata?.swarmDeputyId).toBe("explicit");
    const authorized = withSwarmDeputy(task, runtime, "operator");
    expect(authorized.metadata?.swarmDeputyId).toBe("lead");
    for (const output of ["once", "deny", "maybe once", "offline", "self"]) {
      const sent: InvocationRequest[] = [];
      const h = harness({
        supervisor: () => ({ act: "notify", risk: "unknown", reason: "unknown tool", grant: "workspace" }),
        consultDeputy: input => consultLiveDeputy(input, {
          runtime, nodeId: "node", isLive: () => output !== "offline",
          dispatch: async req => {
            sent.push(req);
            const flight = { id: "consult", invocationId: req.id, requesterId: req.requesterId, targetAgentId: req.targetAgentId };
            await runtime.upsertFlight({ ...flight, state: "running" });
            setTimeout(() => void runtime.upsertFlight({ ...flight, state: "completed", output }), 1);
            return { flightId: flight.id };
          },
        }),
      });
      const answers: string[] = [];
      const waiting = h.service.wait(authorized, { ...prompt(answers), sessionId: output === "self" ? "lead-session" : "worker" });
      await until(() => Boolean(answers.length || h.notifications.length));
      if (output === "offline" || output === "self") expect(sent).toHaveLength(0);
      else expect(sent).toMatchObject([{ targetAgentId: "lead", ensureAwake: false, execution: { session: "existing", targetSessionId: "lead-session" } }]);
      if (output === "once" || output === "deny") {
        expect(answers).toEqual([output]);
        expect(h.notifications).toHaveLength(0);
      } else {
        expect(h.notifications[0]?.nextMoveOwnerId).toBe("operator");
        await h.service.decide("permission-1", "v", "deny");
      }
      await waiting;
      // "Decided without you": only the swarm lead's own answer lands in the ledger.
      const dir = fs.mkdtempSync(join(os.tmpdir(), "scout-deputy-ledger-"));
      try {
        const ledger = new DeputyLedger({ path: join(dir, "deputy-ledger.jsonl") });
        for (const entry of h.logs) {
          const input = deputyLedgerEntryForPermission(entry, id => id === "inv" ? "work-1" : undefined);
          if (input) ledger.record(input);
        }
        if (output === "once" || output === "deny") {
          expect(ledger.list()).toMatchObject([{ id: "dwy-permission-permission-1", kind: "permission_deputy", actorId: "lead",
            subjectId: "permission-1", decision: output, reversible: false }]);
        } else {
          expect(ledger.list()).toEqual([]);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("ACP protected writes and feedback bypass the deputy even before grant evaluation", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), "scout-acp-")));
    try {
      for (const [title, path, level, feedback] of [
        ["write_file", ".env", "ask", false],
        ["write_file", ".env.production.local", "workspace", false],
        ["edit_file", "private.pem", "ask", false],
        ["write_file", "notes.md", "workspace", true],
        ["multiedit", "notes.md", "ask", true],
      ] as const) {
        const spec = await mapAcp(root, { title, kind: "edit", offersAllowOnce: true,
          rawInput: { Path: path, ArtifactMetadata: { RequestFeedback: feedback } } });
        const verdict = superviseNative(spec!, { allowModel: false, grants: [{ scope: "project", path: root, level }] });
        expect(verdict.act).toBe("notify");
        if (!feedback) expect(verdict.risk).toBe("secrets");
        let calls = 0;
        const h = harness({ consultDeputy: async () => { calls++; return { decision: "once" }; } });
        const answers: string[] = [];
        const waiting = h.service.wait({ ...invocation, metadata: { swarmDeputyId: "lead" } },
          { ...prompt(answers), supervisorVerdict: verdict });
        await until(() => h.notifications.length === 1);
        expect(calls).toBe(0);
        await expect(h.service.decideAsDeputy("permission-1", "v", "once", "lead")).rejects.toThrow();
        await h.service.decide("permission-1", "v", "deny");
        await waiting;
        expect(answers).toEqual(["deny"]);
      }
    } finally {
      fs.rmdirSync(root);
    }
  });

  test("Tier 2 red lines bypass the deputy and go straight to the operator, and deputy timeout escalates to the operator", async () => {
    const basePrompt = prompt();
    expect(isDeputyEligiblePermission(basePrompt, { act: "notify", reason: "reads ~/.ssh", risk: "secrets", grant: "project:/work/app" })).toBe(false);
    expect(isDeputyEligiblePermission(basePrompt, { act: "notify", reason: "removes tree", risk: "destructive", grant: "project:/work/app" })).toBe(false);
    expect(isDeputyEligiblePermission(basePrompt, { act: "notify", reason: "hosted CI", risk: "publish", grant: "project:/work/app", list: "ask", rule: "Bash(gh workflow run:*)" })).toBe(false);
    expect(isDeputyEligiblePermission(basePrompt, { act: "notify", reason: "pipe to shell", risk: "network", grant: "project:/work/app", signal: "download-execute" })).toBe(false);
    expect(isDeputyEligiblePermission(basePrompt, { act: "notify", reason: "writes Scout's permission rules", risk: "unknown", grant: "project:/work/app" })).toBe(false);
    expect(isDeputyEligiblePermission({ ...basePrompt, supervisorVerdict: null }, { act: "notify", reason: "unknown", risk: "unknown", grant: "project:/work/app" })).toBe(false);
    // A deputy is an agent, so it approves nothing past the policy's ceiling.
    const network: PermissionSupervisorVerdict = { act: "notify", reason: "workspace does not auto-continue network", risk: "network", grant: "project:/work/app" };
    expect(isDeputyEligiblePermission(basePrompt, network)).toBe(true);
    expect(isDeputyEligiblePermission(basePrompt, { ...network, ceiling: "unattended" })).toBe(true);
    expect(isDeputyEligiblePermission(basePrompt, { ...network, ceiling: "workspace" })).toBe(false);
    expect(isDeputyEligiblePermission(basePrompt, { ...network, risk: "unknown", ceiling: "ask" })).toBe(false);

    // Deputy timeout escalates cleanly to operatorId without stranding the flight.
    const timeoutHarness = harness({
      supervisor: () => ({ act: "notify", reason: "workspace does not auto-continue unknown", risk: "unknown", grant: "project:/work/app" }),
      deputyTimeoutMs: 25,
      consultDeputy: async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { decision: "once" };
      },
    });
    const timeoutAnswers: string[] = [];
    const timeoutWait = timeoutHarness.service.wait(
      { ...invocation, metadata: { swarmDeputyId: "proto-orchestrator" } } as InvocationRequest,
      prompt(timeoutAnswers),
    );
    await until(() => timeoutHarness.notifications.length === 1);
    expect(timeoutHarness.records.get("permission-1")?.nextMoveOwnerId).toBe("operator");
    await expect(
      timeoutHarness.service.decideAsDeputy("permission-1", "v", "project", "proto-orchestrator"),
    ).rejects.toThrow("only grant once or deny");
    await expect(timeoutHarness.service.decideAsDeputy("permission-1", "v", "once", "proto-orchestrator")).rejects.toThrow();
    await timeoutHarness.service.decide("permission-1", "v", "once");
    await timeoutWait;
    expect(timeoutAnswers).toEqual(["once"]);
  });

  const dispatch = {
    sessionId: "scout-session", nodeId: "node", harness: "claude", transport: "claude_stream_json",
    executionResolution: createScoutExecutionResolution({ sessionId: "claude-live-1", resolved: { harness: "claude" } }),
    startedAt: 1, lastAcknowledgedAt: 2,
  };
  const active: FlightRecord = {
    id: "flt-live", invocationId: "inv-live", requesterId: "operator", targetAgentId: "worker",
    state: "running", metadata: { sessionTrace: [dispatch] },
  };
  const match = (flights: FlightRecord[], sessionId: string, harness?: string) =>
    findActivePermissionInvocation(sessionId, harness, {
      nodeId: "node",
      snapshot: { flights: Object.fromEntries(flights.map(f => [f.id, f])), endpoints: {} },
      current: id => flights.find(f => f.invocationId === id),
      invocation: () => ({ conversationId: "chn-live" }),
    });

  test("native prompt identity needs one current dispatch on this host and harness", () => {
    const local = (changes: Partial<typeof dispatch> & { endedAt?: number }) =>
      ({ ...active, metadata: { sessionTrace: [{ ...dispatch, ...changes }] } });
    const resolve = (...flights: FlightRecord[]) => match(flights, "claude-live-1", "claude");
    expect(match([active], dispatch.sessionId, "claude")?.flightId).toBe(active.id);
    expect(resolve(local({ nodeId: "another-host" }))).toBeNull();
    expect(resolve(local({ endedAt: 3 }))).toBeNull();
    expect(match([active], "claude-live-1", "codex")).toBeNull();
    expect(resolve({ ...active, state: "completed" })).toBeNull();
    expect(resolve(active, { ...active, id: "other", invocationId: "another-invocation" })).toBeNull();
    const later = { ...dispatch, sessionId: "next", executionResolution: { ...dispatch.executionResolution, sessionId: "new-native" }, startedAt: 3 };
    expect(resolve({ ...active, metadata: { sessionTrace: [dispatch, later] } })).toBeNull();
    expect(resolve({ ...active, id: "replacement", metadata: { sessionTrace: [later] } }, active)).toBeNull();
    expect(resolve({ ...active, metadata: { dispatchAck: { ...dispatch, acknowledgedAt: 2 } } })?.flightId).toBe(active.id);
  });

  test("a native Claude hook parks the task launched under Scout's session ID and resumes on decide or withdraw", async () => {
    const records = new Map<string, QuestionRecord>();
    const transitions: Array<{ invocationId: string; state: "waiting" | "running"; requestId: string | null; detail?: unknown }> = [];
    let seqId = 0;
    const service = new BrokerPermissionService({
      operatorId: "operator",
      nodeId: "node",
      createId: () => `permission-native-${++seqId}`,
      record: async (record) => { assertValidCollaborationRecord(record); records.set(record.id, record); },
      read: (id) => records.get(id),
      requests: () => [...records.values()],
      flight: () => active,
      invocationForSession: (sessionId, harness) => match([active], sessionId, harness),
      localInvocation: () => true,
      reattach: async () => ({ sessionOpen: false }),
      transition: async (invocationId, state, requestId, detail) => {
        transitions.push({ invocationId, state, requestId, detail });
      },
      notify: () => undefined,
      sleep: async () => undefined,
    });

    const answers: string[] = [];
    const req1 = await service.raise({
      actorId: "worker",
      native: { harness: "claude", toolName: "Bash" },
      prompt: {
        sessionId: "claude-live-1",
        projectRoot: "/work/app",
        harness: "claude",
        text: "Run gh repo view",
        version: "v-1",
        decisions: ["once", "deny"],
        view: { view: "turn.approve.command", command: "gh repo view example/repo" },
        isCurrent: async () => true,
        answer: async (decision) => { answers.push(decision); },
      },
    });
    expect(records.get(req1)).toMatchObject({
      conversationId: "chn-live",
      metadata: { permissionRequest: { invocationId: "inv-live", flightId: "flt-live" } },
    });
    expect(transitions).toEqual([{
      invocationId: "inv-live",
      state: "waiting",
      requestId: req1,
      detail: expect.objectContaining({
        auth: false,
        summary: "Bash: gh repo view example/repo",
        version: "v-1",
        sessionId: "claude-live-1",
        harness: "claude",
      }),
    }]);

    await service.decide(req1, "v-1", "once");
    expect(answers).toEqual(["once"]);
    expect(transitions).toHaveLength(2);
    expect(transitions[1]).toEqual({ invocationId: "inv-live", state: "running", requestId: null, detail: undefined });

    const req2 = await service.raise({
      actorId: "worker",
      native: { harness: "claude", toolName: "Bash" },
      prompt: {
        sessionId: "claude-live-1",
        projectRoot: "/work/app",
        harness: "claude",
        text: "Sign in",
        version: "v-2",
        decisions: ["once", "deny"],
        view: { view: "turn.approve.command", command: "gh auth login" },
        isCurrent: async () => true,
        answer: async () => undefined,
      },
    });
    expect(transitions[2]).toMatchObject({
      invocationId: "inv-live",
      state: "waiting",
      requestId: req2,
      detail: expect.objectContaining({ auth: true, summary: "Bash: gh auth login" }),
    });

    await service.withdraw(req2, "Answered in terminal");
    expect(transitions[3]).toEqual({ invocationId: "inv-live", state: "running", requestId: null, detail: undefined });
  });
});

describe("prompts on one flight", () => {
  function linked() {
    const records = new Map<string, QuestionRecord>();
    let flight = { id: "flt-live", invocationId: "inv-live", requesterId: "operator", targetAgentId: "worker", state: "running" } as FlightRecord;
    let count = 0;
    const service = new BrokerPermissionService({
      operatorId: "operator", nodeId: "node", createId: () => `permission-${++count}`,
      record: async record => { records.set(record.id, record); }, read: id => records.get(id), requests: () => [...records.values()],
      flight: () => flight, invocationForSession: () => ({ invocationId: "inv-live", flightId: "flt-live" }), localInvocation: () => true,
      reattach: async () => ({ sessionOpen: false }), notify: () => undefined, sleep: async () => undefined,
      transition: async (_, state, requestId, detail) => {
        const patch = permissionWaitPatch(flight, state, requestId, "operator", count, detail);
        flight = projectFlightRecord({ ...flight, state: patch.state, metadata: { ...flight.metadata, ...patch.metadata } } as FlightRecord);
      },
    });
    const ask = (version: string, command: string, text = command) => service.raise({
      actorId: "worker", native: { harness: "claude", toolName: "Bash" },
      prompt: { sessionId: "claude-live", projectRoot: "/work/app", harness: "claude", text, version, decisions: ["once", "deny"],
        view: { view: "turn.approve.command", command }, isCurrent: async () => true, answer: async () => undefined },
    });
    return { service, ask, records, flight: () => flight };
  }

  test("two at once keep the flight waiting until both are settled, in either order", async () => {
    for (const order of [[0, 1], [1, 0]] as const) {
      const h = linked();
      const ids = [await h.ask("v-1", "make one"), await h.ask("v-2", "make two")];
      expect(h.flight().waitingOn).toMatchObject({ requestRef: ids[1], summary: "Bash: make two" });
      const [first, last] = order;
      await h.service.decide(ids[first]!, `v-${first + 1}`, "once");
      expect(h.flight()).toMatchObject({ state: "waiting", waitingOn: { requestRef: ids[last] },
        metadata: { permissionRequestId: ids[last], permissionVersion: `v-${last + 1}`, permissionDecisions: ["once", "deny"] } });
      await h.service.withdraw(ids[last]!, "Answered in terminal");
      expect(h.flight().state).toBe("running");
      expect(h.flight().waitingOn).toBeUndefined();
    }
  });

  test("the pending list says which flight a prompt holds, what it offers and how to sign in", async () => {
    const h = linked();
    const id = await h.ask("v-1", "gh auth login --web", "Enter the code ABCD-1234 at https://example.com/login/device");
    expect(h.service.listPending()).toEqual([expect.objectContaining({
      id, version: "v-1", sessionId: "claude-live", invocationId: "inv-live", flightId: "flt-live", decisions: ["once", "deny"],
      actionKind: "command", title: "Approve Command", detail: "gh auth login --web", summary: "Bash: gh auth login --web",
      auth: true, actionUrl: "https://example.com/login/device", createdAt: h.records.get(id)!.createdAt,
    })]);
    await h.service.decide(id, "v-1", "deny");
    expect(h.service.listPending()).toEqual([]);
  });

  test("a request a restart left without its waiter still lists its flight and decisions", () => {
    const h = harness();
    orphan(h, tool, { decisions: ["once", "project", "deny"], harnessSessionId: "native-1" });
    expect(h.service.listPending()).toEqual([expect.objectContaining({
      id: "permission-0", invocationId: "inv", flightId: "flt", harnessSessionId: "native-1",
      decisions: ["once", "project", "deny"], auth: false, actionUrl: null,
    })]);
  });
});
