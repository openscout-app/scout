import { expect, test } from "bun:test";
import { inspectSessionInputRoute, type InspectSessionInputRouteDeps } from "@openscout/runtime/in-place";
import type { ClaudeSessionRecord } from "../claude-session-records.js";

const sessionId = "4cc36bba-a893-461f-a5b1-79c1f6b7e088";
const claude = { harness: "claude", sessionId };
const codex = { harness: "codex", sessionId };
const herdr = { harness: "claude", sessionKind: "id", session: "work", paneId: "w1:p2", status: "idle" };
const tmux = { session: "work", window: "@1", pane: "%3" };
const orca = { host: "orca", terminalHandle: "term:1", paneKey: null } as const;
const record = (fields: Partial<ClaudeSessionRecord> = {}): ClaudeSessionRecord => ({
  pid: 42, sessionId, cwd: "/work/repo", startedAt: null, procStart: null, kind: "interactive",
  entrypoint: "cli", version: null, tmux: null, status: "idle", name: null, nameSource: null, recordPath: "/tmp/42.json",
  ...fields,
});

function deps(overrides: InspectSessionInputRouteDeps = {}): InspectSessionInputRouteDeps {
  return {
    findHerdrPane: async () => null,
    findClaudeRecord: async () => null,
    scoutLaunchedTmuxSessions: async () => new Set(),
    codexThreadPids: async () => [],
    codexHeldByApp: async () => false,
    findCodexTranscript: async () => null,
    locateProcess: async () => null,
    askClaudeChannel: async () => ({ ok: false, code: "channel_unavailable", message: "offline" }),
    readOrcaAgents: async () => [],
    ttyForPid: async () => null,
    self: [],
    selfTty: async () => null,
    tmuxComposerDraft: async () => null,
    codexActivity: async () => "idle",
    computerAgentCall: async () => ({ ok: false, error: "not reachable" }),
    ...overrides,
  };
}

test.each(["permission", "question"] as const)("an exact open %s takes precedence over every input route", async kind => {
  const tried: string[] = [];
  const route = await inspectSessionInputRoute(codex, deps({
    readAnswerGate: async input => { expect(input).toEqual(codex); return { kind, location: "operator card" }; },
    readDirectInput: async () => { tried.push("direct"); return { location: "endpoint", activity: "idle" }; },
  }));
  expect(route).toMatchObject({ kind: "answer_gate", via: kind, location: "operator card", activity: "waiting",
    provenance: "observed", canSteerWhileBusy: false, canQueue: false, alternatives: [] });
  expect(tried).toEqual([]);
});

test("a harness wait overrides a busy-capable direct route even on a lower-priority host", async () => {
  const route = await inspectSessionInputRoute(claude, deps({
    findHerdrPane: async () => herdr,
    findClaudeRecord: async () => record(),
    locateProcess: async () => ({ ...orca, paneKey: "pane-1" }),
    readOrcaAgents: async () => [{ paneKey: "pane-1", agentType: "claude", state: "waiting",
      worktreeId: "tree-1", worktreePath: null, lastAssistantMessage: null }],
    readDirectInput: async () => ({ location: "endpoint", activity: "busy", canSteerWhileBusy: true }),
  }));
  expect(route).toMatchObject({ kind: "answer_gate", via: "harness", location: "Orca term:1", activity: "waiting" });
});

test.each(["runtime", "codex-daemon"] as const)("prefers %s direct input to observed host and desktop alternatives", async wanted => {
  const route = await inspectSessionInputRoute(codex, deps({
    findHerdrPane: async () => ({ ...herdr, harness: "codex" }),
    readDirectInput: async (input, via) => {
      expect(input).toEqual(codex);
      if (wanted === "codex-daemon" && via === "runtime") return null;
      return { location: via, activity: "busy", canSteerWhileBusy: true, canQueue: via === "runtime" };
    },
    codexHeldByApp: async () => true,
    computerAgentCall: async () => ({ ok: true, result: { methods: "composer.focus,composer.submit,terminal.typeText" } }),
  }));
  expect(route).toMatchObject({ kind: "live_direct", via: wanted, location: wanted, activity: "busy", provenance: "observed",
    canSteerWhileBusy: true, canQueue: wanted === "runtime", alternatives: ["live_host", "gui_app", "draft"] });
});

test("a PID-bound Claude channel takes precedence over a pane but is not a durable queue", async () => {
  const reads: unknown[] = [];
  const route = await inspectSessionInputRoute(claude, deps({
    findClaudeRecord: async () => record({ status: "busy", tmux }),
    askClaudeChannel: async request => { reads.push(request); return { ok: true, sessionId, hostPid: 42 }; },
  }));
  expect(reads).toEqual([{ op: "ping", sessionId }]);
  expect(route).toMatchObject({ kind: "live_direct", via: "claude-channel", activity: "busy",
    canSteerWhileBusy: true, canQueue: false, alternatives: ["live_host"] });
});

test("a stale channel prevents a fallback to a terminal even when the pane is known", async () => {
  const route = await inspectSessionInputRoute(claude, deps({
    findClaudeRecord: async () => record({ tmux }),
    askClaudeChannel: async () => ({ ok: true, sessionId, hostPid: 999 }),
  }));
  expect(route).toMatchObject({ kind: "handoff_only", via: null });
});

test("a T3 Code thread is a direct transport that queues a busy turn's input", async () => {
  const route = await inspectSessionInputRoute(claude, deps({
    findClaudeRecord: async () => record({ status: "busy", entrypoint: "t3-code" }),
    locateProcess: async () => ({ host: "t3", threadId: "mcp:49dbe2a3-173b-4028" }),
    ttyForPid: async () => "/dev/ttys009",
  }));
  expect(route).toMatchObject({ kind: "live_direct", via: "t3", location: "T3 Code thread 49dbe2a3", activity: "busy",
    canSteerWhileBusy: false, canQueue: true, alternatives: [] });
});

test.each([
  ["herdr", true, true, true],
  ["orca", false, true, true],
  ["tmux", false, false, true],
  ["terminal", false, false, false],
] as const)("chooses %s in the host ladder", async (via, inHerdr, inOrca, inTmux) => {
  const route = await inspectSessionInputRoute(claude, deps({
    findHerdrPane: async () => inHerdr ? herdr : null,
    locateProcess: async () => inOrca ? orca : null,
    findClaudeRecord: async () => record({ tmux: inTmux ? tmux : null }),
    ttyForPid: async () => "ttys001",
    computerAgentCall: async () => ({ ok: true, result: { methods: "ping,terminal.typeText" } }),
  }));
  expect(route).toMatchObject({ kind: "live_host", via, activity: "idle", provenance: "observed",
    canSteerWhileBusy: false, canQueue: false, alternatives: [] });
});

test("a plain terminal tab is not a live host when Scout Computer can't type into it", async () => {
  const route = await inspectSessionInputRoute(claude, deps({
    findClaudeRecord: async () => record({ tmux: null }),
    ttyForPid: async () => "ttys001",
    computerAgentCall: async () => ({ ok: true, result: { methods: "ping,status" } }),
  }));
  expect(route.kind).not.toBe("live_host");
});

test.each([
  [true, true, "scout-computer", "observed", ["draft"]],
  [true, "send", "scout-computer", "observed", ["draft"]],
  [true, "unversioned", "codex-app", "observed", ["draft"]],
  [true, "bound", "scout-computer", "observed", ["draft"]],
  [true, false, "codex-app", "observed", ["draft"]],
  [false, true, "scout-computer", "inferred", ["resume"]],
] as const)("desktop routing only pings the Scout Computer agent (held: %s, can submit: %s)", async (held, reachable, via, provenance, alternatives) => {
  const calls: string[] = [];
  const options = {
    ...deps({
      codexHeldByApp: async () => held,
      findCodexTranscript: async () => "/tmp/rollout.jsonl",
      computerAgentCall: async method => {
        calls.push(method);
        const send = "ping,composer.inspect,composer.send,composer.interrupt";
        if (reachable === "send") return { ok: true, result: { methods: send, composerSendVersion: "2" } };
        if (reachable === "unversioned") return { ok: true, result: { methods: send } };
        const prefix = reachable === "bound" ? send : "ping";
        return { ok: true, result: { methods: reachable ? prefix + ",composer.focus,composer.submit" : "ping,status" } };
      },
    }),
    draftCodexApp: async () => { calls.push("open"); },
    typeIntoCodexApp: async () => { calls.push("type"); },
  };
  const route = await inspectSessionInputRoute(codex, options);
  expect(route).toMatchObject({ kind: "gui_app", via, provenance, activity: "idle", alternatives,
    canSteerWhileBusy: reachable === "send" || reachable === "bound", canQueue: false });
  expect(calls).toEqual(["ping"]);
});

test("a future exact window observation can report a gate before the app actuator is consulted", async () => {
  expect(await inspectSessionInputRoute(codex, deps({
    readCodexDesktop: async () => ({ location: "Codex window", activity: "waiting" }),
  }))).toMatchObject({ kind: "answer_gate", via: "harness", location: "Codex window" });
});

test.each(["claude", "codex", "grok", "opencode", "pi"])("a stopped %s session has a native resume route", async harness => {
  const route = await inspectSessionInputRoute({ sessionId, harness }, deps({
    readSessionState: async () => "stopped",
  }));
  expect(route).toMatchObject({ kind: "resume", via: "harness", provenance: "inferred", activity: "unknown",
    alternatives: [], canSteerWhileBusy: false, canQueue: false });
});

test("an unheld Codex rollout defaults to native resume when Scout Computer can't submit", async () => {
  expect(await inspectSessionInputRoute(codex, deps({ findCodexTranscript: async () => "/tmp/rollout.jsonl" })))
    .toMatchObject({ kind: "resume", provenance: "inferred" });
});

test("even with live capabilities installed, an unknown ID is not openable", async () => {
  expect(await inspectSessionInputRoute(codex, deps({ computerAgentCall: async () => ({ ok: true, result: { methods: "composer.focus,composer.submit,terminal.typeText" } }) })))
    .toMatchObject({ kind: "handoff_only", via: null, provenance: "unobserved", alternatives: [] });
});

test("a stopped non-resumable session is observed but handoff-only", async () => {
  expect(await inspectSessionInputRoute({ sessionId, harness: "cursor" }, deps({ readSessionState: async () => "stopped" })))
    .toMatchObject({ kind: "handoff_only", provenance: "observed" });
});

test("a Codex writer with no verified surface cannot be resumed or opened beside", async () => {
  expect(await inspectSessionInputRoute(codex, deps({
    codexThreadPids: async () => [42], findCodexTranscript: async () => "/tmp/rollout.jsonl",
    computerAgentCall: async () => ({ ok: true, result: { methods: "composer.focus,composer.submit,terminal.typeText" } }),
  }))).toMatchObject({ kind: "handoff_only", provenance: "observed", alternatives: [] });
});

test("a conflicting Herdr harness is not proof that Codex is stopped", async () => {
  expect(await inspectSessionInputRoute(codex, deps({
    findHerdrPane: async () => herdr, readSessionState: async () => "stopped",
    computerAgentCall: async () => ({ ok: true, result: { methods: "composer.focus,composer.submit,terminal.typeText" } }),
  }))).toMatchObject({ kind: "handoff_only", provenance: "unobserved", alternatives: [] });
});

test("a Claude desktop session is a guarded app route when Scout Computer can drive the app", async () => {
  const desktop = record({ entrypoint: "claude-desktop", hostSessionId: "local_d81eb783-f192-4152-9e67-6ec1dcd3eb70" });
  const methods = "ping,status,composer.focus,composer.submit,drive.begin,drive.status,drive.release,windows.list,input.text,input.key";
  const route = await inspectSessionInputRoute(claude, deps({
    findClaudeRecord: async () => desktop,
    computerAgentCall: async () => ({ ok: true, result: { methods } }),
  }));
  expect(route).toMatchObject({ kind: "gui_app", via: "scout-computer", location: "the Claude desktop app", activity: "idle" });

  const unreachable = await inspectSessionInputRoute(claude, deps({ findClaudeRecord: async () => desktop }));
  expect(unreachable.kind).toBe("handoff_only");
});
