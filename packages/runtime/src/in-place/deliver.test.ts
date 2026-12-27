import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ClaudeSessionRecord } from "../claude-session-records.js";
import type { ComputerAgentCall } from "../computer-use/index.js";

import { codexActivityFromRollout, codexActivityFromTranscript, deliverInPlace, newCodexAppState, parseCodexLockCandidates, probeInPlace, resolveInPlaceOrder, type DeliverInPlaceDeps } from "./deliver.js";
import { parseOrcaWorktreeAgents } from "./orca.js";
import { innermostProcessHost, parseProcessHostEnv, processHostLocations } from "./process-host.js";

const SESSION = "4cc36bba-a893-461f-a5b1-79c1f6b7e088";

test("strict session input refuses wrong or unobserved Herdr harness identity before any prompt", async () => {
  let prompts = 0;
  for (const observation of [{ harness: "claude", sessionKind: "id" }, { harness: "codex", sessionKind: "name" }, {}]) {
    const result = await deliverInPlace({ sessionId: SESSION, harness: "codex", body: "input", requireExactHarness: true }, noHosts({
      findHerdrPane: async (_sessionId, harness) => {
        expect(harness).toBe("codex");
        return { session: "herdr", paneId: "p1", status: "idle", ...observation };
      },
      promptHerdr: async () => { prompts++; },
    }));
    expect(result).toEqual({ ok: false, code: "session_runtime_unobserved" });
  }
  expect(prompts).toBe(0);
});

test("strict session input accepts a correlated Herdr native id and harness, and refuses ambiguous observations", async () => {
  let prompts = 0;
  const input = { sessionId: SESSION, harness: "codex", body: "input", requireExactHarness: true };
  const result = await deliverInPlace(input, noHosts({
    findHerdrPane: async () => ({ session: "herdr", paneId: "p1", status: "idle", harness: "codex", sessionKind: "id" }),
    promptHerdr: async () => { prompts++; },
  }));
  expect(result).toMatchObject({ ok: true, via: "herdr" });
  expect(prompts).toBe(1);
  expect(await deliverInPlace(input, noHosts({ findHerdrPane: async () => { throw new Error("session_ambiguous: two panes"); } })))
    .toEqual({ ok: false, code: "session_ambiguous" });
  expect(await deliverInPlace(input, noHosts({ findHerdrPane: async () => { throw new Error("probe timed out"); } })))
    .toEqual({ ok: false, code: "session_runtime_unobserved" });
});

test("a Claude record that cannot be read, or a pane that cannot be shown to hold it, is never typed into", async () => {
  const strict = { sessionId: SESSION, harness: "claude", body: "input", requireExactHarness: true };
  expect(await deliverInPlace(strict, noHosts({ findClaudeRecord: async () => { throw new Error("ps timed out"); } })))
    .toEqual({ ok: false, code: "session_runtime_unobserved" });
  const unverified = noHosts({
    findClaudeRecord: async () => claudeRecord({ status: "idle", paneUnverified: true, tmux: { session: "work", pane: "%3" } as ClaudeSessionRecord["tmux"] }),
    ttyForPid: async () => "ttys004",
  });
  expect(await deliverInPlace(strict, unverified)).toEqual({ ok: false, code: "not_live" });
});

describe("codexActivityFromRollout", () => {
  let folder: string | null = null;
  afterEach(async () => {
    if (folder) await rm(folder, { recursive: true, force: true });
    folder = null;
  });
  const row = (type: string) => `${JSON.stringify({ type: "event_msg", payload: { type } })}\n`;

  test("each reading takes in only what the rollout gained, and a line still being written is not idle", async () => {
    folder = await mkdtemp(join(tmpdir(), "scout-codex-activity-"));
    const path = join(folder, "rollout.jsonl");
    await writeFile(path, row("task_started") + row("task_complete"));
    expect(await codexActivityFromRollout(path)).toBe("idle");
    expect(await codexActivityFromRollout(path)).toBe("idle");

    // The start of the next turn, half written.
    const started = row("task_started");
    await appendFile(path, started.slice(0, 20));
    expect(await codexActivityFromRollout(path)).toBe("unknown");
    await appendFile(path, started.slice(20));
    expect(await codexActivityFromRollout(path)).toBe("busy");

    await appendFile(path, "not json\n");
    expect(await codexActivityFromRollout(path)).toBe("unknown");
    await appendFile(path, row("turn_aborted"));
    expect(await codexActivityFromRollout(path)).toBe("idle");

    await rm(path);
    expect(await codexActivityFromRollout(path)).toBe("unknown");
  });

  test("two probes at once leave the next reading right", async () => {
    folder = await mkdtemp(join(tmpdir(), "scout-codex-activity-"));
    const path = join(folder, "rollout.jsonl");
    await writeFile(path, row("task_started") + row("task_complete"));
    expect(await Promise.all([codexActivityFromRollout(path), codexActivityFromRollout(path)])).toEqual(["idle", "idle"]);
    await appendFile(path, row("task_started"));
    expect(await codexActivityFromRollout(path)).toBe("busy");
  });

  test("a rollout that was replaced is read from its start", async () => {
    folder = await mkdtemp(join(tmpdir(), "scout-codex-activity-"));
    const path = join(folder, "rollout.jsonl");
    await writeFile(path, row("task_started") + row("task_complete") + row("task_started"));
    expect(await codexActivityFromRollout(path)).toBe("busy");
    await writeFile(path, row("task_started") + row("task_complete"));
    expect(await codexActivityFromRollout(path)).toBe("idle");
  });
});

function claudeRecord(overrides: Partial<ClaudeSessionRecord> = {}): ClaudeSessionRecord {
  return {
    pid: 77085,
    sessionId: SESSION,
    cwd: "/Users/me/orca/workspaces/app/task",
    startedAt: null,
    procStart: null,
    kind: "interactive",
    entrypoint: "cli",
    version: null,
    tmux: null,
    name: "task",
    nameSource: null,
    recordPath: "/tmp/77085.json",
    ...overrides,
  };
}

/** Deps that find nothing and fail loudly if anything types. */
const AGENT_METHODS = "ping,status,composer.focus,composer.submit,terminal.typeText";

/** A Scout Computer agent that answers ping with `methods`; anything else goes to `act`. */
function computerAgent(
  act: ComputerAgentCall = async (method) => { throw new Error(`must not call ${method}`); },
  methods = AGENT_METHODS,
): ComputerAgentCall {
  return async (method, params, options) => method === "ping"
    ? { ok: true, result: { message: "pong", methods } }
    : act(method, params, options);
}

function noHosts(overrides: Partial<DeliverInPlaceDeps> = {}): DeliverInPlaceDeps {
  const never = async () => { throw new Error("must not type here"); };
  return {
    findHerdrPane: async () => null,
    findClaudeRecord: async () => null,
    codexThreadPids: async () => [],
    locateProcess: async () => null,
    self: [],
    selfTty: async () => null,
    readOrcaAgents: async () => [],
    composerEmpty: async () => true,
    promptHerdr: never,
    promptOrca: never,
    promptRex: never,
    promptTmux: never,
    promptT3: never,
    tmuxComposerDraft: async () => null,
    scoutLaunchedTmuxSessions: async () => new Set<string>(),
    ttyForPid: async () => null,
    typeIntoTty: never,
    codexHeldByApp: async () => false,
    inspectLoadedCodexThread: async () => null,
    askClaudeChannel: async () => ({ ok: false, code: "channel_unavailable", message: "no channel" }),
    computerAgentCall: computerAgent(),
    order: ["herdr", "orca", "rex", "tmux", "terminal"],
    ...overrides,
  };
}

describe("parseProcessHostEnv", () => {
  test("reads host variables from ps -E output and ignores the rest", () => {
    const env = parseProcessHostEnv(
      "claude --resume x HOME=/Users/me ORCA_TERMINAL_HANDLE=term_1 ORCA_PANE_KEY=a:b HERDR_SESSION=scout HERDR_PANE_ID=w1:p2 SECRET=nope",
    );
    expect(env).toEqual({ ORCA_TERMINAL_HANDLE: "term_1", ORCA_PANE_KEY: "a:b", HERDR_SESSION: "scout", HERDR_PANE_ID: "w1:p2" });
  });

  test("reads a NUL-separated /proc environ", () => {
    expect(parseProcessHostEnv("HERDR_SESSION=fab\0HERDR_PANE_ID=w2:p2\0PATH=/bin\0"))
      .toEqual({ HERDR_SESSION: "fab", HERDR_PANE_ID: "w2:p2" });
  });

  test("a Herdr pane needs both its session and its pane id", () => {
    expect(processHostLocations({ HERDR_SESSION: "fab" })).toEqual([]);
    expect(processHostLocations({ HERDR_SESSION: "fab", HERDR_PANE_ID: "w2:p2" }))
      .toEqual([{ host: "herdr", session: "fab", paneId: "w2:p2" }]);
  });
});

describe("innermostProcessHost", () => {
  // The case that typed into the sender's own pane: Orca launched from a
  // Herdr shell, so its agents inherit HERDR_* alongside their own ORCA_*.
  const orcaInsideHerdr = parseProcessHostEnv(
    "claude TERM_PROGRAM=Orca ORCA_TERMINAL_HANDLE=term_66 ORCA_PANE_KEY=a:b HERDR_SESSION=scout HERDR_PANE_ID=w1:p1",
  );

  test("TERM_PROGRAM picks the host that spawned the process over inherited ones", () => {
    expect(innermostProcessHost(orcaInsideHerdr)).toEqual({ host: "orca", terminalHandle: "term_66", paneKey: "a:b", worktreeId: null });
    expect(innermostProcessHost({ ...orcaInsideHerdr, TERM_PROGRAM: "herdr" })).toEqual({ host: "herdr", session: "scout", paneId: "w1:p1" });
  });

  test("a T3 Code thread wins over the terminal T3 was started from", () => {
    const env = parseProcessHostEnv(
      "claude TERM_PROGRAM=tmux TMUX=/tmp/tmux-501/default,1,0 TMUX_PANE=%4 T3CODE_THREAD_ID=mcp:0a108bc3-3c0a SECRET=nope",
    );
    expect(env.T3CODE_THREAD_ID).toBe("mcp:0a108bc3-3c0a");
    expect(innermostProcessHost(env)).toEqual({ host: "t3", threadId: "mcp:0a108bc3-3c0a" });
  });

  test("a plain terminal holding inherited host variables is no host", () => {
    expect(innermostProcessHost({ ...orcaInsideHerdr, TERM_PROGRAM: "ghostty" })).toBeNull();
    expect(innermostProcessHost({ HERDR_SESSION: "scout", HERDR_PANE_ID: "w1:p1" })).toBeNull();
  });

  test("recognizes a Rex block from TERM_PROGRAM=rex and REX_BLOCK", () => {
    const env = parseProcessHostEnv(
      "claude TERM_PROGRAM=rex REX_BLOCK=block:61d4a135-ee83-46b0-b598-9ec8ee75c913 REX_SESSION=session:61d4a135-ee83-46b0-b598-9ec8ee75c913",
    );
    expect(innermostProcessHost(env)).toEqual({
      host: "rex",
      blockId: "block:61d4a135-ee83-46b0-b598-9ec8ee75c913",
      sessionId: "session:61d4a135-ee83-46b0-b598-9ec8ee75c913",
    });
  });
});

describe("resolveInPlaceOrder", () => {
  test("defaults to protocol hosts before terminal and desktop input", () => {
    expect(resolveInPlaceOrder({})).toEqual(["t3", "channel", "herdr", "orca", "rex", "tmux", "terminal"]);
  });

  test("a partial override moves named hosts first and keeps the rest", () => {
    expect(resolveInPlaceOrder({ OPENSCOUT_IN_PLACE_ORDER: "orca, bogus" })).toEqual(["orca", "t3", "channel", "herdr", "rex", "tmux", "terminal"]);
    expect(resolveInPlaceOrder({ OPENSCOUT_IN_PLACE_ORDER: "lattices,tmux" })).toEqual(["terminal", "tmux", "t3", "channel", "herdr", "orca", "rex"]);
  });
});

describe("parseOrcaWorktreeAgents", () => {
  test("flattens worktree ps into agents with their pane keys", () => {
    const agents = parseOrcaWorktreeAgents({
      worktrees: [{
        worktreeId: "repo::/w/task",
        path: "/w/task",
        agents: [{ paneKey: "a:b", agentType: "claude", state: "blocked", lastAssistantMessage: "ok?" }, { paneKey: "c:d", state: "strange" }],
      }],
    });
    expect(agents).toEqual([
      { paneKey: "a:b", agentType: "claude", state: "blocked", worktreeId: "repo::/w/task", worktreePath: "/w/task", lastAssistantMessage: "ok?" },
      { paneKey: "c:d", agentType: null, state: "unknown", worktreeId: "repo::/w/task", worktreePath: "/w/task", lastAssistantMessage: null },
    ]);
  });
});

describe("deliverInPlace", () => {
  test("delivers into the Rex block its process environment names", async () => {
    const sent: Array<[string, number, string, string]> = [];
    const uuid = "61d4a135-ee83-46b0-b598-9ec8ee75c913";
    const surface = { backend: "rex" as const, sessionId: `session:${uuid}`, windowId: `window:${uuid}`, blockId: `block:${uuid}` };
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "next step" }, noHosts({
      findClaudeRecord: async () => claudeRecord(),
      locateProcess: async (pid) => pid === 77085
        ? { host: "rex", blockId: surface.blockId, sessionId: surface.sessionId }
        : null,
      resolveRexBlock: async (blockId) => blockId === surface.blockId ? surface : null,
      promptRex: async (resolved, pid, harness, body) => { sent.push([resolved.blockId, pid, harness, body]); },
    }));
    expect(result).toEqual({ ok: true, via: "rex", location: `Rex ${surface.blockId}` });
    expect(sent).toEqual([[surface.blockId, 77085, "claude", "next step"]]);
  });

  test("types into the Orca terminal its process environment names", async () => {
    const sent: Array<[string, string]> = [];
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "next step" }, noHosts({
      findClaudeRecord: async () => claudeRecord(),
      locateProcess: async (pid) => pid === 77085
        ? { host: "orca", terminalHandle: "term_66", paneKey: "a:b", worktreeId: "repo::/w/task" }
        : null,
      readOrcaAgents: async () => [{ paneKey: "a:b", agentType: "claude", state: "done", worktreeId: "repo::/w/task", worktreePath: "/Users/me/orca/workspaces/app/task", lastAssistantMessage: null }],
      promptOrca: async (handle, body) => { sent.push([handle, body]); },
    }));
    expect(result).toEqual({ ok: true, via: "orca", location: "Orca app/task · term_66" });
    expect(sent).toEqual([["term_66", "next step"]]);
  });

  test("an Orca agent waiting on a question is blocked, not typed over", async () => {
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "hi" }, noHosts({
      findClaudeRecord: async () => claudeRecord(),
      locateProcess: async () => ({ host: "orca", terminalHandle: "term_66", paneKey: "a:b", worktreeId: null }),
      readOrcaAgents: async () => [{ paneKey: "a:b", agentType: "claude", state: "waiting", worktreeId: "r::/w", worktreePath: "/w", lastAssistantMessage: null }],
    }));
    expect(result).toMatchObject({ ok: false, code: "session_blocked", via: "orca" });
  });

  test("finds a Herdr pane from the process when Herdr reports no session id", async () => {
    const prompted: string[] = [];
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "go" }, noHosts({
      findClaudeRecord: async () => claudeRecord(),
      locateProcess: async () => ({ host: "herdr", session: "fab", paneId: "w2:p2" }),
      promptHerdr: async (match) => { prompted.push(`${match.session}/${match.paneId}`); },
    }));
    expect(result).toEqual({ ok: true, via: "herdr", location: "Herdr fab · w2:p2" });
    expect(prompted).toEqual(["fab/w2:p2"]);
  });

  describe("a session T3 Code runs for a thread", () => {
    const THREAD = "mcp:0a108bc3-3c0a-4508-a0c8-b54d16ef888b";
    const inT3 = (overrides: Partial<DeliverInPlaceDeps> = {}) => noHosts({
      findClaudeRecord: async () => claudeRecord({ entrypoint: "t3-code" }),
      locateProcess: async (pid) => pid === 77085 ? { host: "t3", threadId: THREAD } : null,
      ttyForPid: async () => "/dev/ttys009",
      order: ["herdr", "orca", "tmux", "t3", "channel", "terminal"],
      ...overrides,
    });

    test("is sent to the thread, never typed into a terminal", async () => {
      const sent: Array<[string, string]> = [];
      const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "tighten the header" }, inT3({
        findClaudeRecord: async () => claudeRecord({ entrypoint: "t3-code", status: "busy" }),
        promptT3: async (thread, body) => { sent.push([thread, body]); },
      }));
      expect(result).toEqual({ ok: true, via: "t3", location: "T3 Code thread 0a108bc3" });
      expect(sent).toEqual([[THREAD, "tighten the header"]]);
    });

    test("is refused while the thread waits on a permission or question", async () => {
      const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "hi" }, inT3({
        findClaudeRecord: async () => claudeRecord({ entrypoint: "t3-code", status: "waiting" }),
      }));
      expect(result).toEqual({ ok: false, code: "session_blocked", via: "t3", location: "T3 Code thread 0a108bc3" });
    });

    test("the caller's own thread is never a target", async () => {
      const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "hi" }, inT3({
        self: [{ host: "t3", threadId: THREAD }],
      }));
      expect(result).toEqual({ ok: false, code: "not_live" });
    });

    test("is reported live by the probe", async () => {
      const probe = await probeInPlace({ sessionId: SESSION, harness: "claude" }, inT3({
        findClaudeRecord: async () => claudeRecord({ entrypoint: "t3-code", status: "idle" }),
      }));
      expect(probe).toEqual({ live: true, via: "t3", location: "T3 Code thread 0a108bc3", activity: "idle" });
    });
  });

  test("a Codex thread in an Orca terminal is found through its lock holder", async () => {
    const result = await deliverInPlace({ sessionId: SESSION, harness: "codex", body: "go" }, noHosts({
      codexThreadPids: async () => [4242],
      locateProcess: async (pid) => pid === 4242 ? { host: "orca", terminalHandle: "term_cx", paneKey: null, worktreeId: null } : null,
      promptOrca: async () => {},
    }));
    expect(result).toEqual({ ok: true, via: "orca", location: "Orca term_cx" });
  });

  test("the order decides between two hosts that both hold the session", async () => {
    const deps = (order: DeliverInPlaceDeps["order"]) => noHosts({
      findClaudeRecord: async () => claudeRecord({ tmux: { session: "work", pane: "%3" } as ClaudeSessionRecord["tmux"] }),
      locateProcess: async () => ({ host: "herdr", session: "fab", paneId: "w1:p1" }),
      promptHerdr: async () => {},
      promptTmux: async () => {},
      order,
    });
    expect((await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, deps(["herdr", "orca", "tmux", "terminal"]))))
      .toMatchObject({ ok: true, via: "herdr" });
    expect((await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, deps(["tmux", "herdr", "orca", "terminal"]))))
      .toMatchObject({ ok: true, via: "tmux", location: "tmux work · %3" });
  });

  test("a tmux composer holding unsent text is not typed into", async () => {
    const typed: string[] = [];
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      findClaudeRecord: async () => claudeRecord({ tmux: { session: "work", pane: "%3" } as ClaudeSessionRecord["tmux"] }),
      tmuxComposerDraft: async () => "half a thought",
      promptTmux: async (_target, body) => { typed.push(body); },
    }));
    expect(result).toEqual({
      ok: false,
      code: "busy",
      via: "tmux",
      location: "tmux work · %3",
      detail: "The composer holds unsent text. Nothing was typed.",
    });
    expect(typed).toEqual([]);
  });

  test("the caller is told just before the first keystroke, and only when every check has passed", async () => {
    const events: string[] = [];
    const tmuxPane = (overrides: Partial<DeliverInPlaceDeps> = {}) => noHosts({
      findClaudeRecord: async () => claudeRecord({ tmux: { session: "work", pane: "%3" } as ClaudeSessionRecord["tmux"] }),
      promptTmux: async () => { events.push("keystroke"); },
      ...overrides,
    });
    const before = (place: { via: string; location: string }) => { events.push(`before ${place.via} ${place.location}`); };

    expect(await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x", beforeKeystroke: before }, tmuxPane()))
      .toEqual({ ok: true, via: "tmux", location: "tmux work · %3" });
    expect(events).toEqual(["before tmux tmux work · %3", "keystroke"]);

    // A composer holding a draft is refused before the caller is told anything.
    events.length = 0;
    await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x", beforeKeystroke: before }, tmuxPane({ tmuxComposerDraft: async () => "half a thought" }));
    expect(events).toEqual([]);
  });

  test("a caller that refuses the keystroke stops it, and the refusal says nothing was sent", async () => {
    const typed: string[] = [];
    const result = await deliverInPlace({
      sessionId: SESSION,
      harness: "claude",
      body: "x",
      beforeKeystroke: () => { throw new Error("journal unavailable"); },
    }, noHosts({
      findClaudeRecord: async () => claudeRecord(),
      locateProcess: async () => ({ host: "herdr", session: "fab", paneId: "w2:p2" }),
      promptHerdr: async (_match, body) => { typed.push(body); },
    }));
    expect(result).toEqual({
      ok: false,
      code: "in_place_failed",
      via: "herdr",
      location: "Herdr fab · w2:p2",
      nothingSent: true,
      detail: "journal unavailable",
    });
    expect(typed).toEqual([]);
  });

  test("Scout's own background copies are never targets", async () => {
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      findClaudeRecord: async () => claudeRecord({ tmux: { session: "flat-claude-1", pane: "%1" } as ClaudeSessionRecord["tmux"] }),
    }));
    expect(result).toEqual({ ok: false, code: "not_live" });
  });

  test("never types into the caller's own pane", async () => {
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      findHerdrPane: async () => ({ session: "scout", paneId: "w1:p1", status: "idle" }),
      findClaudeRecord: async () => claudeRecord(),
      locateProcess: async () => ({ host: "orca", terminalHandle: "term_self", paneKey: null, worktreeId: null }),
      self: [{ host: "herdr", session: "scout", paneId: "w1:p1" }, { host: "orca", terminalHandle: "term_self", paneKey: null, worktreeId: null }],
      order: ["herdr", "orca", "tmux"],
    }));
    expect(result).toEqual({ ok: false, code: "not_live" });
  });

  test("never types into the caller's own terminal tab", async () => {
    const typed: string[] = [];
    const deps = (selfTty: string | null) => noHosts({
      findClaudeRecord: async () => claudeRecord(),
      ttyForPid: async () => "ttys002",
      typeIntoTty: async (tty) => { typed.push(tty); },
      selfTty: async () => selfTty,
    });
    expect(await deliverInPlace({ sessionId: SESSION, body: "x" }, deps("ttys002"))).toEqual({ ok: false, code: "not_live" });
    expect(await deliverInPlace({ sessionId: SESSION, body: "x" }, deps("ttys009"))).toMatchObject({ ok: true, via: "scout-computer" });
    expect(typed).toEqual(["ttys002"]);
  });

  test("a terminal tab the agent can't type into is not_live, and nothing is typed", async () => {
    const calls: string[] = [];
    const result = await deliverInPlace({ sessionId: SESSION, body: "x" }, noHosts({
      findClaudeRecord: async () => claudeRecord(),
      ttyForPid: async () => "ttys002",
      typeIntoTty: undefined,
      computerAgentCall: computerAgent(async (method) => { calls.push(method); return { ok: true }; }, "ping,status"),
    }));
    expect(result).toEqual({ ok: false, code: "not_live" });
    expect(calls).toEqual([]);
  });

  test("a terminal tab is typed into through the agent, by its tty", async () => {
    const calls: Array<{ method: string; params?: Record<string, string> }> = [];
    const result = await deliverInPlace({ sessionId: SESSION, body: "reply" }, noHosts({
      findClaudeRecord: async () => claudeRecord(),
      ttyForPid: async () => "ttys002",
      typeIntoTty: undefined,
      computerAgentCall: computerAgent(async (method, params) => { calls.push({ method, params }); return { ok: true }; }),
    }));
    expect(result).toMatchObject({ ok: true, via: "scout-computer", location: "terminal ttys002" });
    expect(calls).toEqual([{ method: "terminal.typeText", params: { tty: "ttys002", text: "reply", enter: "true" } }]);
  });

  test("nothing holding the session is not_live", async () => {
    expect(await deliverInPlace({ sessionId: SESSION, body: "x" }, noHosts())).toEqual({ ok: false, code: "not_live" });
  });
});

describe("native app drafts", () => {
  test.each([
    ["short", "review & reply?"],
    ["ellipsis-shaped", "x".repeat(237) + "..."],
    ["long", "x".repeat(300)],
  ])("drafts a %s reply without querying Accessibility, activity, or submitting", async (_label, body) => {
    const drafts: string[][] = [];
    const never = async (): Promise<never> => { throw new Error("must not submit or query Accessibility"); };
    const result = await deliverInPlace({ sessionId: SESSION, harness: "codex", body, mode: "draft" }, noHosts({
      codexHeldByApp: async () => true,
      draftCodexApp: async (...args) => { drafts.push(args); },
      computerAgentCall: never,
      codexActivity: never,
      typeIntoCodexApp: never,
      findHerdrPane: never,
    }));
    expect(result).toMatchObject({ ok: true, delivered: "draft" });
    expect(drafts).toEqual([[SESSION, body]]);
  });

  test("never falls back to terminal submission or starts a missing thread", async () => {
    for (const harness of [undefined, "claude", "codex"]) {
      const result = await deliverInPlace({ sessionId: SESSION, harness, body: "hello", mode: "draft" }, noHosts());
      expect(result.ok).toBe(false);
      expect(result).toMatchObject({ code: harness === "codex" ? "not_live" : "draft_unsupported" });
    }
  });

  test("reports a URL transport failure without claiming delivery", async () => {
    expect(await deliverInPlace({ sessionId: SESSION, harness: "codex", body: "hi", mode: "draft" }, noHosts({
      codexHeldByApp: async () => true,
      draftCodexApp: async () => { throw new Error("URL handler unavailable"); },
    }))).toMatchObject({ ok: false, code: "in_place_failed", detail: "URL handler unavailable" });
  });
});

describe("native app submission activity guard", () => {
  test("without an agent that can submit a composer, nothing opens or reaches it", async () => {
    for (const agent of [computerAgent(undefined, "ping,status"), async () => ({ ok: false, error: "not reachable" })] as ComputerAgentCall[]) {
      const calls: string[] = [];
      const result = await deliverInPlace({ sessionId: SESSION, harness: "codex", body: "reply" }, noHosts({
        codexHeldByApp: async () => true,
        codexActivity: async () => { calls.push("activity"); return "idle"; },
        draftCodexApp: async () => { calls.push("draft"); },
        computerAgentCall: async (method, params, options) => { calls.push(method); return agent(method, params, options); },
        typeIntoCodexApp: async () => { calls.push("submit"); },
      }));
      expect(result).toMatchObject({ ok: false, code: "in_place_failed", via: "scout-computer", nothingSent: true });
      expect(calls).toEqual(["activity", "ping"]);
    }
  });

  test.each(["busy", "unknown"] as const)("never opens or submits a %s thread", async activity => {
    let submitted = false;
    const result = await deliverInPlace({ sessionId: SESSION, harness: "codex", body: "reply" }, noHosts({ codexHeldByApp: async () => true, codexActivity: async () => activity, typeIntoCodexApp: async () => { submitted = true; } }));
    expect(result).toMatchObject({ ok: false, code: activity === "busy" ? "busy" : "activity_unknown" });
    expect(submitted).toBe(false);
  });
  test.each([true, false])("submits through Scout Computer, rechecking activity between focus and Return (already held: %s)", async alreadyHeld => {
    const folder = await mkdtemp(join(tmpdir(), "scout-app-send-"));
    try {
      const transcript = join(folder, "rollout.jsonl");
      await writeFile(transcript, "");
      const calls: string[] = [];
      let held = alreadyHeld;
      let opening = false;
      const input = { sessionId: SESSION, harness: "codex", body: "reply" };
      const deps = noHosts({
        codexHeldByApp: async () => {
          if (opening && !held) {
            held = true;
            return false; // The first post-open ownership probe is too early.
          }
          return held;
        },
        codexActivity: async () => { calls.push("idle"); return "idle"; },
        findCodexTranscript: async id => { expect(id).toBe(SESSION); return transcript; },
        draftCodexApp: async (id, body) => {
          calls.push("open");
          expect([id, body]).toEqual([SESSION, "reply"]);
          opening = !alreadyHeld;
        },
        computerAgentCall: async (method, params) => {
          calls.push(method);
          if (method === "ping") return { ok: true, result: { methods: AGENT_METHODS } };
          expect(params).toMatchObject({ bundleId: "com.openai.codex", text: input.body });
          if (method === "composer.focus") return { ok: true, result: { pid: "77" } };
          expect(params?.pid).toBe("77");
          await appendFile(transcript, JSON.stringify({ payload: { type: "user_message", message: input.body } }) + "\n");
          return { ok: true, result: { status: "submitted" } };
        },
      });

      if (!alreadyHeld) {
        expect(await deliverInPlace(input, deps)).toEqual({ ok: false, code: "not_live" });
        expect(calls).toEqual([]);
      }
      expect(await deliverInPlace({ ...input, openAppIfNeeded: !alreadyHeld }, deps)).toMatchObject({ ok: true, via: "scout-computer" });
      expect(calls).toEqual(["idle", "ping", "open", "idle", "composer.focus", "idle", "composer.submit"]);
    } finally { await rm(folder, { recursive: true, force: true }); }
  });

  test("open and send refuses to open beside a non-app Codex writer", async () => {
    const never = async () => { throw new Error("must not touch the app"); };
    const result = await deliverInPlace({ sessionId: SESSION, harness: "codex", body: "reply", openAppIfNeeded: true }, noHosts({
      codexThreadPids: async () => [12345],
      draftCodexApp: never,
      computerAgentCall: never,
    }));
    expect(result).toEqual({ ok: false, code: "not_live" });
  });
});

test("native lifecycle uses harness events, fails closed on partial tails", () => {
  const event = (type: string) => JSON.stringify({ type: "event_msg", payload: { type } }) + "\n";
  expect(codexActivityFromTranscript("")).toBe("unknown");
  expect(codexActivityFromTranscript(event("task_started"))).toBe("busy");
  expect(codexActivityFromTranscript(event("task_started") + event("task_complete"))).toBe("idle");
  expect(codexActivityFromTranscript(event("turn_aborted"))).toBe("idle");
  expect(codexActivityFromTranscript(event("task_complete") + event("task_started"))).toBe("busy");
  expect(codexActivityFromTranscript(event("task_complete") + "{partial")).toBe("unknown");
});


test("unsafe surfaces refuse without positive empty-composer evidence before checkpoint or input", async () => {
  let touched = 0;
  const touch = async () => { touched++; };
  const surfaces: Partial<DeliverInPlaceDeps>[] = [
    { findHerdrPane: async () => ({ session: "herdr", paneId: "p1", status: "idle" }) },
    { findClaudeRecord: async () => claudeRecord({ status: "idle" }),
      locateProcess: async () => ({ host: "orca", terminalHandle: "t1", paneKey: null }) },
    { findClaudeRecord: async () => claudeRecord({ status: "idle" }), ttyForPid: async () => "ttys004" },
  ];
  for (const surface of surfaces) {
    for (const composerEmpty of [undefined, async () => false, async () => { throw new Error("read failed"); }]) {
      const result = await deliverInPlace({
        sessionId: SESSION, harness: "claude", body: "task", beforeKeystroke: touch,
      }, noHosts({ ...surface, composerEmpty, promptHerdr: touch, promptOrca: touch, typeIntoTty: touch }));
      expect(result).toMatchObject({ ok: false, code: "in_place_failed", nothingSent: true });
    }
  }
  expect(touched).toBe(0);
});

test("tmux refuses failed or missing composer observations before checkpoint or paste", async () => {
  let touched = 0;
  for (const read of [async () => undefined, async () => { throw new Error("capture timeout"); }]) {
    const result = await deliverInPlace({
      sessionId: SESSION, harness: "claude", body: "task", beforeKeystroke: async () => { touched++; },
    }, noHosts({
      findClaudeRecord: async () => claudeRecord({ status: "idle", tmux: { session: "work", pane: "%3" } as ClaudeSessionRecord["tmux"] }),
      tmuxComposerDraft: read, promptTmux: async () => { touched++; },
    }));
    expect(result).toMatchObject({ ok: false, code: "in_place_failed", nothingSent: true });
  }
  expect(touched).toBe(0);
});

describe("the Scout channel", () => {
  const ORDER = ["herdr", "orca", "tmux", "channel", "terminal"] as const;
  /** A channel that answers for SESSION and records what it was given. */
  function channel(reply: "ok" | "not_accepted" | "no_answer" = "ok", hostPid: number | null = 77085) {
    const asked: Array<{ op: string; sessionId: string; body?: string }> = [];
    return {
      asked,
      askClaudeChannel: async (request: { op: "ping"; sessionId: string } | { op: "deliver"; sessionId: string; body: string }) => {
        asked.push(request);
        if (request.sessionId !== SESSION) return { ok: false as const, code: "channel_unavailable" as const, message: "none" };
        if (request.op === "ping" || reply === "ok") return { ok: true as const, sessionId: SESSION, hostPid };
        return reply === "no_answer"
          ? { ok: false as const, code: "channel_no_answer" as const, message: "no answer" }
          : { ok: false as const, code: "channel_not_accepted" as const, message: "not accepted" };
      },
    };
  }

  test("a Claude session in a plain terminal tab or a background job gets the words through its channel, not its tty", async () => {
    for (const kind of ["interactive", "bg"]) {
      const scout = channel();
      const typedTty: string[] = [];
      const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "check the build", requireExactHarness: true }, noHosts({
        order: [...ORDER],
        askClaudeChannel: scout.askClaudeChannel,
        findClaudeRecord: async () => claudeRecord({ kind, status: "busy" }),
        ttyForPid: async () => "ttys014",
        typeIntoTty: async (tty) => { typedTty.push(tty); },
      }));
      expect(result).toEqual({ ok: true, via: "claude-channel", location: "Claude channel 4cc36bba" });
      expect(scout.asked.filter((request) => request.op === "deliver")).toEqual([{ op: "deliver", sessionId: SESSION, body: "check the build", expectedHostPid: 77085 }]);
      expect(typedTty).toEqual([]);
    }
  });

  test("the delivery records itself before the words go", async () => {
    const scout = channel();
    const events: string[] = [];
    const result = await deliverInPlace({
      sessionId: SESSION, harness: "claude", body: "x",
      beforeKeystroke: (place) => { events.push(`before:${place.via}`); },
    }, noHosts({ order: [...ORDER], findClaudeRecord: async () => claudeRecord({ status: "idle" }), askClaudeChannel: async (request) => {
      if (request.op === "deliver") events.push("deliver");
      return scout.askClaudeChannel(request);
    } }));
    expect(result).toMatchObject({ ok: true, via: "claude-channel" });
    expect(events).toEqual(["before:claude-channel", "deliver"]);
  });

  test("a channel counts only beside a live record held by the process it runs in", async () => {
    const delivered = (scout: ReturnType<typeof channel>) => scout.asked.some((request) => request.op === "deliver");
    // No live record: a channel left naming a closed session is not proof.
    const orphan = channel();
    expect(await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({ order: [...ORDER], askClaudeChannel: orphan.askClaudeChannel })))
      .toEqual({ ok: false, code: "not_live" });
    expect(orphan.asked).toEqual([]);
    // After /clear or /resume the process holds another session; its old name is not this session.
    for (const hostPid of [4242, null]) {
      const moved = channel("ok", hostPid);
      const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
        order: [...ORDER], askClaudeChannel: moved.askClaudeChannel,
        findClaudeRecord: async () => claudeRecord({ kind: "bg", jobId: "abcdef01", status: "idle" }),
        findClaudeBackground: async () => { throw new Error("a channel conflict must prevent attach"); },
      }));
      expect(result).toMatchObject({ ok: false, code: "session_ambiguous" });
      expect(delivered(moved)).toBe(false);
    }
    // Scout's own background copy of the session is never the operator's.
    const copy = channel();
    const fromCopy = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      order: [...ORDER], askClaudeChannel: copy.askClaudeChannel,
      findClaudeRecord: async () => claudeRecord({ status: "idle", tmux: { session: "flat-4cc36bba", pane: "%9" } as ClaudeSessionRecord["tmux"] }),
    }));
    expect(fromCopy).toEqual({ ok: false, code: "not_live" });
    expect(copy.asked).toEqual([]);
  });

  test("a session at a permission prompt is refused as blocked with nothing sent", async () => {
    const scout = channel();
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      order: [...ORDER], askClaudeChannel: scout.askClaudeChannel, findClaudeRecord: async () => claudeRecord({ status: "waiting" }),
    }));
    expect(result).toEqual({ ok: false, code: "session_blocked", via: "claude-channel", location: "Claude channel 4cc36bba" });
    expect(scout.asked.some((request) => request.op === "deliver")).toBe(false);
  });

  test("the sender's own session is never reached through its own channel", async () => {
    const scout = channel();
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      order: [...ORDER], askClaudeChannel: scout.askClaudeChannel, ownSessionIds: [SESSION],
    }));
    expect(result).toEqual({ ok: false, code: "not_live" });
    expect(scout.asked).toEqual([]);
  });

  test("a refusal says nothing was sent; silence after the words were written does not", async () => {
    let attachments = 0;
    const findClaudeBackground = async () => { attachments++; return null; };
    const findClaudeRecord = async () => claudeRecord({ kind: "bg", jobId: "abcdef01", status: "idle" });
    const refused = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      order: [...ORDER], askClaudeChannel: channel("not_accepted").askClaudeChannel, findClaudeRecord,
    }));
    expect(refused).toMatchObject({ ok: false, code: "in_place_failed", via: "claude-channel", nothingSent: true });
    const silent = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      order: [...ORDER], askClaudeChannel: channel("no_answer").askClaudeChannel, findClaudeRecord, findClaudeBackground,
    }));
    expect(silent).toMatchObject({ ok: false, code: "in_place_failed", via: "claude-channel" });
    expect("nothingSent" in silent).toBe(false);
    expect(attachments).toBe(0);
  });

  test("a tmux pane that holds the session is still typed into first, and Codex never asks a channel", async () => {
    const scout = channel();
    const pasted: string[] = [];
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      order: [...ORDER],
      askClaudeChannel: scout.askClaudeChannel,
      findClaudeRecord: async () => claudeRecord({ status: "idle", tmux: { session: "work", pane: "%3" } as ClaudeSessionRecord["tmux"] }),
      promptTmux: async (target) => { pasted.push(target); },
    }));
    expect(result).toMatchObject({ ok: true, via: "tmux" });
    expect(pasted).toEqual(["%3"]);

    const codex = channel();
    expect(await deliverInPlace({ sessionId: SESSION, harness: "codex", body: "x" }, noHosts({ order: [...ORDER], askClaudeChannel: codex.askClaudeChannel })))
      .toEqual({ ok: false, code: "not_live" });
    expect(codex.asked).toEqual([]);
  });

  test("the probe reports the channel as the place, with the harness's own activity", async () => {
    const scout = channel();
    const probe = await probeInPlace({ sessionId: SESSION, harness: "claude", requireExactHarness: true }, noHosts({
      order: [...ORDER], askClaudeChannel: scout.askClaudeChannel, findClaudeRecord: async () => claudeRecord({ kind: "bg", status: "idle" }),
    }));
    expect(probe).toEqual({ live: true, via: "claude-channel", location: "Claude channel 4cc36bba", activity: "idle" });
    // Leaving the channel out of the order leaves a background job out of reach.
    expect(await probeInPlace({ sessionId: SESSION, harness: "claude" }, noHosts({
      askClaudeChannel: scout.askClaudeChannel, findClaudeRecord: async () => claudeRecord({ kind: "bg", status: "idle" }), ttyForPid: async () => "ttys014",
    }))).toEqual({ live: false, code: "not_live", held: true });
  });
});

test("parseCodexLockCandidates keeps Codex CLI and desktop app processes while skipping unrelated ones", () => {
  const candidates = parseCodexLockCandidates([
    "  101 /sbin/launchd",
    " 50547 /opt/homebrew/bin/codex --full-auto",
    " 50600 /Applications/Codex.app/Contents/MacOS/Codex",
    " 50601 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
    " 50700 /usr/bin/ssh mini",
  ].join("\n"));
  expect([...candidates.entries()]).toEqual([
    [50547, "/opt/homebrew/bin/codex --full-auto"],
    [50600, "/Applications/Codex.app/Contents/MacOS/Codex"],
    [50601, "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"],
  ]);
});

describe("a Claude session the desktop app runs", () => {
  const DESKTOP = "local_d81eb783-f192-4152-9e67-6ec1dcd3eb70";
  const desktopRecord = (overrides: Partial<ClaudeSessionRecord> = {}) =>
    claudeRecord({ entrypoint: "claude-desktop", hostSessionId: DESKTOP, ...overrides });
  const DESKTOP_METHODS = `${AGENT_METHODS},drive.begin,drive.status,drive.release,windows.list,input.text,input.key`;

  test("is typed into through the app, by the app's own session id, never resumed", async () => {
    const typed: unknown[] = [];
    const result = await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "look", requireExactHarness: true }, noHosts({
      findClaudeRecord: async () => desktopRecord({ status: "idle" }),
      ttyForPid: async () => "ttys009",
      typeIntoClaudeApp: async (input) => { typed.push(input); },
    }));
    expect(result).toEqual({ ok: true, via: "scout-computer", location: "the Claude desktop app" });
    expect(typed).toEqual([{ desktopSessionId: DESKTOP, transcriptPath: null, body: "look" }]);
  });

  test("refuses a busy or blocked session, and a host whose Scout Computer can't drive the app", async () => {
    const never = async () => { throw new Error("must not type"); };
    expect(await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      findClaudeRecord: async () => desktopRecord({ status: "busy" }), typeIntoClaudeApp: never,
    }))).toMatchObject({ ok: false, code: "busy", location: "the Claude desktop app" });
    expect(await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      findClaudeRecord: async () => desktopRecord({ status: "waiting" }), typeIntoClaudeApp: never,
    }))).toMatchObject({ ok: false, code: "session_blocked" });
    expect(await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      findClaudeRecord: async () => desktopRecord({ status: "idle" }),
    }))).toMatchObject({ ok: false, code: "in_place_failed", nothingSent: true, detail: expect.stringContaining("Scout Computer isn't running") });
  });

  test("reports a refusal from the app route without claiming delivery", async () => {
    const { ClaudeDesktopDeliveryError } = await import("./claude-desktop.js");
    expect(await deliverInPlace({ sessionId: SESSION, harness: "claude", body: "x" }, noHosts({
      findClaudeRecord: async () => desktopRecord({ status: "idle" }),
      typeIntoClaudeApp: async () => { throw new ClaudeDesktopDeliveryError("The Claude app isn't showing \"t\"; nothing was sent.", true); },
    }))).toEqual({ ok: false, code: "in_place_failed", via: "scout-computer", location: "the Claude desktop app",
      detail: "The Claude app isn't showing \"t\"; nothing was sent.", nothingSent: true });
  });

  test("probes live when Scout Computer can drive the app, and says where it is when it can't", async () => {
    const record = async () => desktopRecord({ status: "idle" });
    expect(await probeInPlace({ sessionId: SESSION, harness: "claude", requireExactHarness: true }, noHosts({
      findClaudeRecord: record, computerAgentCall: computerAgent(undefined, DESKTOP_METHODS),
    }))).toEqual({ live: true, via: "scout-computer", location: "the Claude desktop app", activity: "idle" });
    expect(await probeInPlace({ sessionId: SESSION, harness: "claude", requireExactHarness: true }, noHosts({
      findClaudeRecord: record,
    }))).toEqual({ live: false, code: "not_live", held: true, claudeDesktop: true });
  });

  test("a terminal session is not taken for a desktop one", async () => {
    expect(await probeInPlace({ sessionId: SESSION, harness: "claude" }, noHosts({
      findClaudeRecord: async () => claudeRecord({ entrypoint: "cli", hostSessionId: DESKTOP }),
      computerAgentCall: computerAgent(undefined, DESKTOP_METHODS),
    }))).toEqual({ live: false, code: "not_live", held: true });
  });
});

test("Phase 0: probeInPlace returns session_runtime_unobserved when Codex app lock probe throws", async () => {
  expect(await probeInPlace({ sessionId: SESSION, harness: "codex" }, noHosts({
    codexHeldByApp: async () => { throw new Error("lsof timed out"); },
  }))).toEqual({ live: false, code: "session_runtime_unobserved" });
});

describe("Phase 1: Codex managed daemon and mid-turn desktop steering", () => {
  test("probeInPlace and deliverInPlace route Codex managed daemon threads before desktop GUI", async () => {
    const steered: Array<{ threadId: string; turnId: string; text: string }> = [];
    const probe = await probeInPlace({ sessionId: SESSION, harness: "codex", requireExactHarness: true }, noHosts({
      inspectLoadedCodexThread: async () => ({ state: "active", turnId: "turn-9" }),
    }));
    expect(probe).toEqual({
      live: true,
      via: "codex-daemon",
      location: "Codex managed daemon",
      activity: "busy",
    });

    const delivered = await deliverInPlace({
      sessionId: SESSION,
      harness: "codex",
      body: "Focus on unit tests",
      mode: "steer",
      requireExactHarness: true,
    }, noHosts({
      inspectLoadedCodexThread: async () => ({ state: "active", turnId: "turn-9" }),
      steerLoadedCodexThread: async (threadId, turnId, text) => {
        steered.push({ threadId, turnId, text });
        return { status: "accepted", outcome: "steered", turnId };
      },
    }));
    expect(delivered).toEqual({ ok: true, via: "codex-daemon", location: "Codex managed daemon" });
    expect(steered).toEqual([{ threadId: SESSION, turnId: "turn-9", text: "Focus on unit tests" }]);
  });

  describe("Codex desktop app", () => {
    const OTHER = "01999999-0000-7000-8000-000000000002";
    const METHODS = "ping,composer.inspect,composer.focus,composer.submit";
    const V2 = "ping,composer.inspect,composer.send,composer.interrupt";
    const MIXED = METHODS + ",composer.send";

    /** The app as Scout meets it: one thread showing, a draft per thread, and a prompt link that replaces a draft. */
    async function codexApp(setup: {
      showing?: string; drafts?: Record<string, string>; activity?: "idle" | "busy" | "unknown"; methods?: string;
      inspect?: Record<string, string>; refuseInspect?: string; followsLinks?: boolean;
      config?: { followUpQueueMode?: "steer" | "queue"; composerEnterBehavior?: "enter" | "cmdAlways" | "cmdIfMultiline" };
      onDraft?: () => void;
      skipRecord?: boolean;
      sendError?: string;
      version?: string | null;
      limit?: string;
      activityOnOpen?: "busy" | "unknown";
      threadTitle?: string | null;
      firstTitleAfterOpen?: string;
    } = {}) {
      const folder = await mkdtemp(join(tmpdir(), "codex-app-"));
      const transcript = join(folder, "rollout.jsonl");
      await writeFile(transcript, "");
      const app = {
        sendParams: undefined as Record<string, string> | undefined,
        showing: setup.showing ?? OTHER, drafts: { ...setup.drafts } as Record<string, string>,
        activity: setup.activity ?? "busy", sent: [] as Array<{ thread: string; text: string }>, calls: [] as string[],
      };
      const follow = (id: string) => { if (setup.followsLinks !== false) app.showing = id; };
      const deps = noHosts({
        codexAppSettleMs: 0,
        codexConfirmMs: 0,
        codexThreadTitle: () => setup.threadTitle === null ? undefined : setup.threadTitle ?? "Target",
        codexAppState: newCodexAppState(),
        codexHeldByApp: async () => true,
        codexActivity: async () => app.activity,
        findCodexTranscript: async () => transcript,
        codexDesktopConfig: async () => ({ followUpQueueMode: "unknown", composerEnterBehavior: "unknown", ...setup.config }),
        openCodexThread: async (id) => { app.calls.push("open"); follow(id); if (setup.activityOnOpen) app.activity = setup.activityOnOpen; },
        draftCodexApp: async (id, body) => { app.calls.push("draft"); follow(id); if (setup.followsLinks !== false) app.drafts[id] = body; setup.onDraft?.(); },
        computerAgentCall: async (method, params) => {
          app.calls.push(method);
          const text = app.drafts[app.showing] ?? "";
          if (method === "ping") return { ok: true, result: {
            methods: setup.methods ?? METHODS,
            ...(setup.version !== null ? { composerSendVersion: setup.version ?? "2" } : {}),
            ...(setup.limit ? { composerSendMaxLength: setup.limit } : {}),
          } };
          if (method === "composer.inspect") return setup.refuseInspect
            ? { ok: false, error: setup.refuseInspect }
            : { ok: true, result: { empty: String(!text), draftLength: String(text.length), composerCount: "1", modalBlocked: "false", windowCount: "1",
              activeWindowTitle: (app.calls.at(-2) === "open" ? setup.firstTitleAfterOpen : undefined)
                ?? (app.showing === SESSION ? "Target" : "Other Thread"),
              ...setup.inspect } };
          if (method === "composer.send") {
            app.sendParams = params;
            if (setup.sendError) return { ok: false, error: setup.sendError };
            const message = params?.text ?? "";
            app.sent.push({ thread: app.showing, text: message });
            if (!setup.skipRecord) await recorded(message);
            return { ok: true, result: { submitMethod: "button", mode: params?.mode ?? "" } };
          }
          if (text !== params?.text) return { ok: false, error: "The composer changed or lost focus; nothing was submitted." };
          if (method === "composer.focus") return { ok: true, result: { pid: "77" } };
          if (method !== "composer.submit") throw new Error(`unexpected ${method}`);
          app.sent.push({ thread: app.showing, text });
          app.drafts[app.showing] = "";
          await appendFile(transcript, JSON.stringify({ payload: { type: "user_message", message: text } }) + "\n");
          return { ok: true, result: { status: "submitted" } };
        },
      });
      const recorded = (text: string) => appendFile(transcript, JSON.stringify({ payload: { type: "user_message", message: text } }) + "\n");
      const send = (mode: "steer" | "submit" = "steer", body = "steer now", sessionId = SESSION) => deliverInPlace({ sessionId, harness: "codex", body, mode }, deps);
      return { app, deps, send, recorded, [Symbol.asyncDispose]: () => rm(folder, { recursive: true, force: true }) };
    }

    test.each([
      ["submit", "idle", "cmdAlways", V2],
      ["steer", "busy", "cmdIfMultiline", METHODS + ",composer.send,composer.interrupt"],
    ] as const)("%s uses guarded send with the host's %s activity", async (mode, activity, composerEnterBehavior, methods) => {
      const body = "first\nsecond";
      await using codex = await codexApp({ activity, methods, inspect: { activeWindowTitle: "TARGET — Codex" }, config: { composerEnterBehavior } });
      expect(await codex.send(mode, body)).toMatchObject({ ok: true, via: "scout-computer" });
      expect(codex.app.calls).toEqual(["ping", "composer.inspect", "open", "composer.inspect", "composer.send"]);
      expect(codex.app.sendParams).toEqual({
        bundleId: "com.openai.codex", text: body, mode, allowBusy: String(mode === "steer"),
        enterBehavior: composerEnterBehavior, expectedThreadTitle: "Target",
      });
      expect(codex.app.sent).toEqual([{ thread: SESSION, text: body }]);
    });

    test.each(["Codex", "ChatGPT", "", "Other Thread"])("a failed switch to the target refuses window '%s'", async activeWindowTitle => {
      await using codex = await codexApp({ methods: MIXED, followsLinks: false, inspect: { activeWindowTitle } });
      expect(await codex.send()).toMatchObject({ ok: false, nothingSent: true, detail: expect.stringContaining("wrong_window") });
      expect(codex.app.calls).not.toContain("composer.send");
      expect(codex.app.calls).not.toContain("draft");
    });

    test("a delayed title update is rechecked without reopening or dropping the send guard", async () => {
      await using codex = await codexApp({ methods: V2, firstTitleAfterOpen: "ChatGPT" });
      expect(await codex.send()).toMatchObject({ ok: true });
      expect(codex.app.calls).toEqual(["ping", "composer.inspect", "open", "composer.inspect", "composer.inspect", "composer.send"]);
      expect(codex.app.sendParams?.expectedThreadTitle).toBe("Target");
    });

    test("an untitled idle thread uses the exact-text bound path with plain Return", async () => {
      await using codex = await codexApp({ methods: MIXED, threadTitle: null, activity: "idle", config: { composerEnterBehavior: "enter" } });
      expect(await codex.send("submit")).toMatchObject({ ok: true });
      expect(codex.app.calls.slice(-3)).toEqual(["draft", "composer.focus", "composer.submit"]);
      expect(codex.app.calls).not.toContain("composer.send");
      expect(codex.app.sent).toEqual([{ thread: SESSION, text: "steer now" }]);
    });

    test.each([
      ["steer", "busy", MIXED, "enter", null],
      ["submit", "idle", V2, "enter", ""],
      ["submit", "idle", MIXED, "cmdAlways", "  "],
      ["submit", "idle", MIXED, "cmdIfMultiline", null],
    ] as const)("untitled %s with %s activity, %s and %s refuses before navigation", async (mode, activity, methods, composerEnterBehavior, threadTitle) => {
      await using codex = await codexApp({ methods, threadTitle, activity, followsLinks: false, config: { composerEnterBehavior } });
      expect(await codex.send(mode, "first\nsecond")).toMatchObject({
        ok: false, nothingSent: true, detail: expect.stringContaining("no title"),
      });
      expect(codex.app.calls).toEqual(["ping"]);
    });

    test.each([null, "1", "2beta"])("send version %s uses bound submission, never unguarded send", async version => {
      await using codex = await codexApp({ methods: MIXED, version });
      expect(await codex.send()).toMatchObject({ ok: true });
      expect(codex.app.calls.slice(-3)).toEqual(["draft", "composer.focus", "composer.submit"]);
      expect(codex.app.calls).not.toContain("composer.send");
    });

    test.each(["x".repeat(4001), "x" + "\t".repeat(1000)])("oversized idle text uses bound submission", async body => {
      await using codex = await codexApp({ methods: MIXED, activity: "idle" });
      expect(await codex.send("submit", body)).toMatchObject({ ok: true });
      expect(codex.app.calls.slice(-3)).toEqual(["draft", "composer.focus", "composer.submit"]);
      expect(codex.app.sent).toEqual([{ thread: SESSION, text: body }]);
    });

    test.each(["cmdAlways", "cmdIfMultiline"] as const)("oversized idle text reports the length limit with %s", async composerEnterBehavior => {
      await using codex = await codexApp({ methods: MIXED, activity: "idle", limit: "5", config: { composerEnterBehavior } });
      const result = await codex.send("submit", "one\ntwo");
      expect(result).toMatchObject({ ok: false, nothingSent: true, detail: expect.stringContaining("5 characters") });
      expect(codex.app.calls).toEqual(["ping"]);
    });

    test.each([
      ["busy", MIXED, "x".repeat(4001), "4000", "4000"],
      ["idle", V2, "x" + "\t".repeat(1000), undefined, "4000"],
      ["busy", MIXED, "x\ty", "5", "5"],
      ["idle", MIXED, "\x1b[31mred", undefined, "control"],
      ["idle", MIXED, "stop\x03", undefined, "control"],
      ["busy", MIXED, "delete\x7f", undefined, "control"],
    ] as const)("invalid %s input is refused before navigation", async (activity, methods, body, limit, reason) => {
      await using codex = await codexApp({ methods, activity, limit });
      expect(await codex.send(activity === "busy" ? "steer" : "submit", body)).toMatchObject({
        ok: false, code: "in_place_failed", nothingSent: true, detail: expect.stringContaining(reason),
      });
      expect(codex.app.calls).toEqual(["ping"]);
    });

    test("the advertised limit counts Swift characters after tab and newline normalization", async () => {
      await using codex = await codexApp({ methods: V2, version: "3", limit: "6" });
      expect(await codex.send("steer", "😀\t\r\n")).toMatchObject({ ok: true });
      expect(codex.app.calls.at(-1)).toBe("composer.send");
    });

    test.each([["busy", "busy"], ["unknown", "activity_unknown"]] as const)(
      "thread becoming %s during navigation is a clean refusal", async (activityOnOpen, code) => {
        await using codex = await codexApp({ methods: V2, activity: "idle", activityOnOpen });
        expect(await codex.send("submit")).toMatchObject({ ok: false, code, nothingSent: true });
        expect(codex.app.calls).not.toContain("composer.send");
      },
    );

    test("a send acknowledgement and an older matching transcript entry are not proof", async () => {
      await using codex = await codexApp({ methods: V2, skipRecord: true });
      await codex.recorded("steer now");
      const result = await codex.send();
      expect(result).toMatchObject({ ok: false, detail: expect.stringContaining("not recorded") });
      expect(result).toMatchObject({ nothingSent: false });
      expect(codex.app.sent).toHaveLength(1);
    });

    test.each([
      ["draft", { drafts: { [SESSION]: "human draft" } }, "busy"],
      ["modal", { inspect: { modalBlocked: "true" } }, "session_blocked"],
      ["queued follow-ups", { config: { followUpQueueMode: "queue" } }, "in_place_failed"],
    ] as const)("%s blocks guarded send without touching the composer", async (_, setup, code) => {
      await using codex = await codexApp({ ...setup, methods: V2 });
      const drafts = { ...codex.app.drafts };
      expect(await codex.send()).toMatchObject({ ok: false, code, nothingSent: true });
      expect(codex.app.drafts).toEqual(drafts);
      expect(codex.app.calls).not.toContain("draft");
      expect(codex.app.calls).not.toContain("composer.send");
    });

    test.each([METHODS, "ping,composer.focus,composer.submit"])("legacy %s refuses multiline Cmd+Return before opening", async methods => {
      await using codex = await codexApp({ methods, activity: "idle", config: { composerEnterBehavior: "cmdIfMultiline" } });
      expect(await codex.send("submit", "first\nsecond")).toMatchObject({ ok: false, nothingSent: true, detail: expect.stringContaining("Cmd+Return") });
      expect(codex.app.calls).toEqual(["ping"]);
    });

    test.each([
      ["[wrong_thread] Window changed; refusing to submit.", "in_place_failed"],
      ["[user_draft_present] Refusing to overwrite draft.", "busy"],
      ["[session_blocked] A dialog appeared.", "session_blocked"],
      ["[invalid_params] Text is too long.", "in_place_failed"],
      ["[composer_focus_failed] Cannot focus.", "in_place_failed"],
    ] as const)("a last-moment refusal never falls back to a prompt link: %s", async (sendError, code) => {
      await using codex = await codexApp({ methods: MIXED, sendError });
      expect(await codex.send()).toMatchObject({ ok: false, code, nothingSent: true, detail: sendError });
      expect(codex.app.calls.at(-1)).toBe("composer.send");
      expect(codex.app.sent).toEqual([]);
    });

    test.each([
      "[composer_draft_uncertain] A modal appeared after typing; draft may remain.",
      "[composer_focus_lost] Nothing was sent.",
      "[composer_text_mismatch] Draft left unsubmitted.",
      "[session_blocked] Late dialog; draft may remain.",
      "[wrong_thread] Window changed after typing.",
      "[ambiguous_window] Typing has started.",
      "App exited between chunks. Nothing was sent.",
      "Timed out on composer.send.",
    ])(
      "an uncertain send does not claim an untouched composer: %s", async sendError => {
        await using codex = await codexApp({ methods: MIXED, sendError });
        const result = await codex.send();
        expect(result).toMatchObject({ ok: false, detail: expect.stringContaining(sendError) });
        expect(result).toMatchObject({ nothingSent: false });
        expect(codex.app.calls.at(-1)).toBe("composer.send");
      },
    );

    test.each([["steer", "busy"], ["submit", "idle"]] as const)("%s reaches the exact thread while another one is showing", async (mode, activity) => {
      await using codex = await codexApp({ activity });
      expect(await codex.send(mode)).toEqual({ ok: true, via: "scout-computer", location: "the Codex desktop app" });
      expect(codex.app.sent).toEqual([{ thread: SESSION, text: "steer now" }]);
      expect(codex.app.calls).toEqual(["ping", "composer.inspect", "open", "composer.inspect", "draft", "composer.focus", "composer.submit"]);
    });

    test("a draft in the target thread is kept, though the prompt link would replace it", async () => {
      await using codex = await codexApp({ drafts: { [SESSION]: "half-typed" } });
      expect(await codex.send()).toMatchObject({ ok: false, code: "busy", detail: expect.stringContaining("user_draft_present") });
      expect(codex.app.drafts[SESSION]).toBe("half-typed");
      expect(codex.app.calls).not.toContain("draft");
      expect(codex.app.sent).toEqual([]);
    });

    test("the app stays on the thread someone is typing in", async () => {
      await using codex = await codexApp({ drafts: { [OTHER]: "half-typed" } });
      expect(await codex.send()).toMatchObject({ ok: false, code: "busy" });
      expect(codex.app.showing).toBe(OTHER);
      expect(codex.app.drafts[OTHER]).toBe("half-typed");
      expect(codex.app.calls).not.toContain("open");
    });

    test("nothing is sent when the app does not follow the link", async () => {
      await using codex = await codexApp({ followsLinks: false });
      expect(await codex.send()).toMatchObject({ ok: false, code: "in_place_failed" });
      expect(codex.app.sent).toEqual([]);
    });

    test("identical text in another thread is that thread's draft, not Scout's", async () => {
      await using codex = await codexApp({ drafts: { [OTHER]: "steer now" }, followsLinks: false });
      expect(await codex.send()).toMatchObject({ ok: false, code: "busy" });
      expect(codex.app.sent).toEqual([]);
    });

    test.each([["busy", "busy"], ["unknown", "activity_unknown"]] as const)(
      "a draft left when activity becomes %s is not marked untouched and submits once when idle", async (activity, code) => {
        let first = true;
        await using codex = await codexApp({ activity: "idle", onDraft: () => { if (first) codex.app.activity = activity; first = false; } });
        expect(await codex.send("submit")).toMatchObject({ ok: false, code, nothingSent: false, detail: expect.stringContaining("still in the thread's composer") });
        expect(codex.app.drafts[SESSION]).toBe("steer now");
        codex.app.activity = "idle";
        expect(await codex.send("submit")).toMatchObject({ ok: true });
        expect(codex.app.sent).toEqual([{ thread: SESSION, text: "steer now" }]);
      },
    );

    test("text Scout left that a person sent is not sent again", async () => {
      await using codex = await codexApp({ activity: "idle", onDraft: () => { codex.app.activity = "busy"; } });
      expect(await codex.send("submit")).toMatchObject({ ok: false, code: "busy" });
      codex.app.drafts[SESSION] = "";
      await codex.recorded("steer now");
      codex.app.activity = "idle";
      codex.app.calls.length = 0;
      expect(await codex.send("submit")).toMatchObject({ ok: true, recordedAfter: 0 });
      expect(codex.app.sent).toEqual([]);
      expect(codex.app.calls).toEqual(["ping"]);
    });

    test("a later steer with the same words is sent, not taken for the one that missed its turn", async () => {
      let first = true;
      await using codex = await codexApp({ onDraft: () => { if (first) codex.app.activity = "idle"; first = false; } });
      expect(await codex.send()).toMatchObject({ ok: false, reason: "no_active_turn" });
      codex.app.drafts[SESSION] = "";
      await codex.recorded("steer now");
      codex.app.activity = "busy";
      expect(await codex.send()).toMatchObject({ ok: true });
      expect(codex.app.sent).toEqual([{ thread: SESSION, text: "steer now" }]);
    });

    test("a new message replaces text Scout left, which is not a person's draft", async () => {
      let first = true;
      await using codex = await codexApp({ onDraft: () => { if (first) codex.app.activity = "idle"; first = false; } });
      expect(await codex.send("steer", "old")).toMatchObject({ ok: false, reason: "no_active_turn" });
      expect(await codex.send("submit", "new")).toMatchObject({ ok: true });
      expect(codex.app.sent).toEqual([{ thread: SESSION, text: "new" }]);
    });

    test("two deliveries at once each reach their own thread", async () => {
      await using codex = await codexApp();
      expect(await Promise.all([codex.send("steer", "for one"), codex.send("steer", "for two", OTHER)])).toMatchObject([{ ok: true }, { ok: true }]);
      expect(codex.app.sent).toEqual([{ thread: SESSION, text: "for one" }, { thread: OTHER, text: "for two" }]);
    });

    test("another delivery cannot move the app off a draft before it is read", async () => {
      await using codex = await codexApp({ showing: "neither", drafts: { [SESSION]: "half-typed" } });
      await Promise.all([codex.send("steer", "for one"), codex.send("steer", "for two", OTHER)]);
      expect(codex.app.drafts[SESSION]).toBe("half-typed");
    });

    test("a waiting message does not keep pulling the app back to a thread with a draft", async () => {
      await using codex = await codexApp({ drafts: { [SESSION]: "half-typed" } });
      for (let poll = 0; poll < 3; poll += 1) {
        expect(await codex.send()).toMatchObject({ ok: false, code: "busy" });
        codex.app.showing = OTHER;
      }
      expect(codex.app.calls.filter((call) => call === "open")).toHaveLength(1);
    });

    test("an idle thread is not steered, so a steer never starts a turn", async () => {
      await using codex = await codexApp({ activity: "idle" });
      expect(await codex.send()).toMatchObject({ ok: false, nothingSent: true, detail: expect.stringContaining("no active turn") });
      expect(codex.app.calls).toEqual(["ping"]);
    });

    test("a turn that ends just before Return is not steered", async () => {
      await using codex = await codexApp({ onDraft: () => { codex.app.activity = "idle"; } });
      expect(await codex.send()).toMatchObject({ ok: false, nothingSent: true, reason: "no_active_turn", detail: expect.stringContaining("still in the thread's composer") });
      expect(codex.app.sent).toEqual([]);
    });

    test.each([
      ["the composer cannot be read", { refuseInspect: "Operator consent is required" }, "Operator consent is required"],
      ["no composer is showing", { inspect: { composerCount: "0" } }, "composer_not_found"],
      ["two windows are open", { inspect: { windowCount: "2" } }, "ambiguous_window"],
      ["Codex queues follow-ups", { config: { followUpQueueMode: "queue" } }, "set to queue"],
      ["Codex sends with Cmd+Return", { config: { composerEnterBehavior: "cmdAlways" } }, "Cmd+Return"],
      ["Scout Computer cannot read a composer", { methods: "ping,composer.focus,composer.submit" }, "requires a Scout Computer"],
    ] as const)("a steer is refused before the app moves when %s", async (_name, setup, detail) => {
      await using codex = await codexApp(setup);
      expect(await codex.send()).toMatchObject({ ok: false, code: "in_place_failed", nothingSent: true, detail: expect.stringContaining(detail) });
      expect(codex.app.calls.filter((call) => call !== "ping" && call !== "composer.inspect")).toEqual([]);
    });

    test("a permission prompt blocks the steer", async () => {
      await using codex = await codexApp({ inspect: { modalBlocked: "true" } });
      expect(await codex.send()).toMatchObject({ ok: false, code: "session_blocked" });
      expect(codex.app.calls).not.toContain("open");
    });

    test("a protocol-only caller never reaches the app", async () => {
      await using codex = await codexApp({ activity: "idle" });
      expect(await deliverInPlace({ sessionId: SESSION, harness: "codex", body: "remote", mode: "submit", allowGuiFallback: false }, codex.deps))
        .toMatchObject({ ok: false, nothingSent: true, detail: expect.stringContaining("ui_policy_denied") });
      expect(codex.app.calls).toEqual([]);
    });
  });
});
