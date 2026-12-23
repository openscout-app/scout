import { afterEach, describe, expect, test } from "bun:test";
import {
  OBSERVED_SESSION_BRIEF_SCHEMA,
  OBSERVED_SESSION_FLEET_RADAR_SCHEMA,
  OBSERVED_SESSION_RADAR_SCHEMA,
  type ObservedSessionBrief,
  type ObservedSessionFleetRadar,
  type ObservedSessionRadar,
} from "@openscout/protocol";

import { scoutCommandHelp } from "../command-help.ts";
import { createScoutCommandContext } from "../context.ts";
import { parsePeekCommandOptions, parseRadarCommandOptions, resolveRadarProjectFilter } from "../options.ts";
import { findScoutCommandRegistration } from "../registry.ts";
import {
  buildObservedSessionBriefQuery,
  readObservedSessionBrief,
  readObservedSessionRadar,
} from "../../lib/core/runtime-read.ts";
import { renderObservedSessionBrief, runPeekCommand, waitForTailStreamActivity } from "./peek.ts";
import { renderObservedSessionFleetRadar, renderObservedSessionRadar, runRadarCommand } from "./radar.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeRadar(overrides: Partial<ObservedSessionRadar> = {}): ObservedSessionRadar {
  return {
    schema: OBSERVED_SESSION_RADAR_SCHEMA,
    nodeId: "node-1",
    scannedAt: 1_700_000_000_000,
    availability: "available",
    totalMatched: 2,
    truncated: false,
    sessions: [
      {
        identity: { nodeId: "node-1", harness: "codex", nativeSessionId: "sess-alpha" },
        links: [{ kind: "agent", id: "tlm" }],
        title: "Milestone sweep",
        cwd: "/workspace/scout",
        repoName: "scout",
        branch: "feat/live-session-briefs",
        activity: {
          state: "working",
          lastActivityAt: 1_700_000_000_000,
          ageSeconds: 4,
          activeTool: "bash",
        },
        headline: "Running CLI verification suite",
        changedFileCount: 3,
        hasBlocker: false,
      },
      {
        identity: { nodeId: "node-1", harness: "claude", nativeSessionId: "sess-beta" },
        links: [],
        title: "Auth audit",
        cwd: "/workspace/talkie",
        repoName: "talkie",
        branch: "main",
        activity: {
          state: "waiting_for_approval",
          lastActivityAt: 1_699_999_880_000,
          ageSeconds: 120,
          activeTool: "edit",
        },
        headline: "Waiting on approval for config write",
        changedFileCount: 1,
        hasBlocker: true,
      },
    ],
    ...overrides,
  };
}

function makeBrief(overrides: Partial<ObservedSessionBrief> = {}): ObservedSessionBrief {
  return {
    schema: OBSERVED_SESSION_BRIEF_SCHEMA,
    identity: { nodeId: "node-1", harness: "codex", nativeSessionId: "sess-alpha" },
    links: [{ kind: "agent", id: "tlm" }],
    title: "Milestone sweep",
    cwd: "/workspace/scout",
    activity: {
      state: "working",
      lastActivityAt: 1_700_000_000_000,
      ageSeconds: 5,
      activeTool: "bash",
    },
    workspace: {
      available: true,
      repoRoot: "/workspace/scout",
      repoName: "scout",
      branch: "feat/live-session-briefs",
      headCommit: "abc1234",
      dirtyFiles: ["src/cli/radar.ts", "src/cli/peek.ts", "src/mcp/scout-mcp.ts"],
      changedCount: 3,
      ahead: 2,
      behind: 0,
    },
    goal: "Build read-only live session briefs and wire MCP tools.",
    latestIntent: "Verifying radar and peek CLI rendering.",
    recentActions: [
      { kind: "tool_call", tool: "read", target: "src/cli/runtime-read.ts", status: "completed", at: 1 },
      { kind: "file_change", tool: "write", target: "src/cli/commands/radar.ts", status: "completed", at: 2 },
      { kind: "file_change", tool: "write", target: "src/cli/commands/peek.ts", status: "completed", at: 3 },
      { kind: "file_change", tool: "edit", target: "src/mcp/scout-mcp.ts", status: "completed", at: 4 },
      { kind: "command", tool: "bash", target: "bun test packages/cli", status: "completed", at: 5 },
      { kind: "command", tool: "bash", target: "bun run check", status: "running", at: 6 },
    ],
    touchedFiles: [
      { path: "src/cli/commands/peek.ts", state: "modified", touches: 3, lastTouchedAt: 3 },
      { path: "src/cli/runtime-read.ts", state: "read", touches: 1, lastTouchedAt: 1 },
    ],
    blockers: [],
    coverage: {
      transcriptBytes: 12_400,
      headTailTruncated: false,
      gitAvailable: true,
      redacted: true,
      scannedAt: 1_700_000_000_000,
    },
    ...overrides,
  };
}

function mockBrokerFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: URL; method: string }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    calls.push({ url, method: init?.method ?? "GET" });
    return handler(url, init);
  }) as typeof fetch;
  return calls;
}

function createMemoryContext(mode: "plain" | "json" = "plain", cwd = "/workspace/scout") {
  const lines: string[] = [];
  const context = createScoutCommandContext({
    cwd,
    env: {
      OPENSCOUT_BROKER_URL: "https://broker.test",
      OPENSCOUT_BROKER_SOCKET_PATH: "",
    },
    outputMode: mode,
    stdout: (line) => lines.push(line),
    stderr: () => {},
    isTty: false,
  });
  return { context, lines };
}

describe("radar and peek option parsing", () => {
  test("parses radar filters and preserves bare repo basenames while resolving explicit paths", () => {
    expect(resolveRadarProjectFilter("talkie", "/workspace/scout", "/home/dev")).toBe("talkie");
    expect(resolveRadarProjectFilter(".", "/workspace/scout", "/home/dev")).toBe("/workspace/scout");
    expect(resolveRadarProjectFilter("../talkie", "/workspace/scout", "/home/dev")).toBe("/workspace/talkie");
    expect(resolveRadarProjectFilter("~/repos/talkie", "/workspace/scout", "/home/dev")).toBe("/home/dev/repos/talkie");
    const parsed = parseRadarCommandOptions(["--query", "rune vs electron", "--model", "astra", "--limit", "5"], "/workspace/scout");
    expect(parsed.query).toBe("rune vs electron");
    expect(parsed.model).toBe("astra");
    expect(parsed.limit).toBe(5);

    expect(
      parseRadarCommandOptions(["--project", "../talkie", "--active", "--limit", "15", "--json"], "/workspace/scout"),
    ).toMatchObject({
      project: "/workspace/talkie",
      activeOnly: true,
      limit: 15,
      json: true,
    });

    for (const bad of [
      ["--limit", "0"],
      ["--limit", "101"],
      ["--project"],
      ["--project", "a", "--project", "b"],
      ["positional"],
      ["--unknown"],
    ]) {
      expect(() => parseRadarCommandOptions(bad, "/workspace/scout")).toThrow();
    }
  });

  test("parses peek selectors, watch defaults, and rejects invalid flag combinations", () => {
    expect(parsePeekCommandOptions(["tlm"], "/workspace/scout")).toMatchObject({
      ref: "tlm",
      watch: false,
      until: undefined,
      timeoutSeconds: 120,
    });

    expect(
      parsePeekCommandOptions(["sess-alpha", "--harness", "codex", "--node", "node-1", "--watch"], "/workspace/scout"),
    ).toMatchObject({
      ref: "sess-alpha",
      harness: "codex",
      nodeId: "node-1",
      watch: true,
      until: "idle",
      timeoutSeconds: 120,
    });

    expect(
      parsePeekCommandOptions(["@tlm", "--watch", "--until=blocked", "--timeout=45", "--json"], "/workspace/scout"),
    ).toMatchObject({
      ref: "@tlm",
      watch: true,
      until: "blocked",
      timeoutSeconds: 45,
      json: true,
    });

    for (const bad of [
      [],
      ["a", "b"],
      ["tlm", "--until", "idle"],
      ["tlm", "--timeout", "30"],
      ["tlm", "--watch", "--until", "done"],
      ["tlm", "--watch", "--timeout", "0"],
      ["tlm", "--harness"],
      ["tlm", "--node"],
    ]) {
      expect(() => parsePeekCommandOptions(bad, "/workspace/scout")).toThrow();
    }
  });
});

describe("runtime-read radar and brief helpers", () => {
  test("builds exact brief query parameters and rejects mixed or incomplete selectors", () => {
    expect(Object.fromEntries(buildObservedSessionBriefQuery({ ref: "@tlm", harness: "codex" }))).toEqual({
      ref: "tlm",
      harness: "codex",
    });
    expect(
      Object.fromEntries(
        buildObservedSessionBriefQuery({ nodeId: "node-1", harness: "codex", nativeSessionId: "Native-1" }),
      ),
    ).toEqual({
      nodeId: "node-1",
      harness: "codex",
      nativeSessionId: "Native-1",
    });

    expect(() => buildObservedSessionBriefQuery({ ref: "tlm", nativeSessionId: "Native-1", nodeId: "n", harness: "codex" }))
      .toThrow("mixed_session_selector");
    expect(() => buildObservedSessionBriefQuery({ nativeSessionId: "Native-1", harness: "codex" }))
      .toThrow("invalid_session_selector");
    expect(() => buildObservedSessionBriefQuery({})).toThrow("invalid_session_selector");
  });

  test("reads radar and brief over GET only and surfaces HTTP status + error codes", async () => {
    const radar = makeRadar();
    const brief = makeBrief();
    const calls = mockBrokerFetch((url) => {
      if (url.pathname === "/v1/observed-sessions/radar") {
        return Response.json(radar);
      }
      if (url.pathname === "/v1/observed-sessions/brief") {
        if (url.searchParams.get("ref") === "unlinked") {
          return Response.json({ error: "session_inventory_unavailable", hint: "Incomplete coverage (codex: unavailable). Check the transcript directory." }, { status: 503 });
        }
        if (url.searchParams.get("ref") === "ambiguous") {
          return Response.json({ error: "ambiguous_session_ref" }, { status: 409 });
        }
        return Response.json(brief);
      }
      return new Response(null, { status: 404 });
    });

    const { context } = createMemoryContext();
    const radarResult = await readObservedSessionRadar(context, {
      project: "scout",
      activeOnly: true,
      limit: 10,
    });
    expect(radarResult).toEqual(radar);
    expect(calls[0]?.method).toBe("GET");
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({
      project: "scout",
      activeOnly: "1",
      limit: "10",
    });

    const briefResult = await readObservedSessionBrief(context, {
      nodeId: "node-1",
      harness: "codex",
      nativeSessionId: "sess-alpha",
    });
    expect(briefResult).toEqual(brief);
    expect(calls[1]?.method).toBe("GET");

    await expect(readObservedSessionBrief(context, { ref: "ambiguous" })).rejects.toThrow(
      "HTTP 409 ambiguous_session_ref",
    );
    await expect(readObservedSessionBrief(context, { ref: "unlinked" })).rejects.toThrow(
      "HTTP 503 session_inventory_unavailable (Incomplete coverage (codex: unavailable). Check the transcript directory.)",
    );
  });
});

describe("scout radar and scout peek commands", () => {
  test("renders scannable radar table in plain mode and exact JSON in --json mode", async () => {
    const radar = makeRadar({ totalMatched: 5, truncated: true });
    radar.sessions[1]!.delivery = { via: "claude-channel", state: "blocked" };
    mockBrokerFetch(() => Response.json(radar));

    const plain = createMemoryContext("plain");
    await runRadarCommand(plain.context, ["--active"]);
    const rendered = plain.lines.join("\n");
    expect(rendered).toContain("STATE");
    expect(rendered).toContain("MCP channel · blocked");
    expect(rendered).toContain("SESSION");
    expect(rendered).toContain("REPO@BRANCH");
    expect(rendered).toContain("HEADLINE");
    expect(rendered).toContain("FILES");
    expect(rendered).toContain("working (4s)");
    expect(rendered).toContain("tlm (codex)");
    expect(rendered).toContain("scout@feat/live-session-briefs");
    expect(rendered).toContain("waiting_for_approval (2m)");
    expect(rendered).toContain("… showing 2 of 5 sessions on node-1");

    const json = createMemoryContext("json");
    await runRadarCommand(json.context, []);
    expect(JSON.parse(json.lines[0]!)).toEqual(radar);

    expect(renderObservedSessionRadar(makeRadar({ sessions: [], availability: "not_scanned" }))).toContain(
      "has not scanned",
    );
  });

  test("renders a bounded <=20-line brief with identity, workspace, goal, intent, last 5 actions, and blockers", async () => {
    const brief = makeBrief({
      blockers: ["Waiting for operator approval on deploy step"],
      coverage: {
        transcriptBytes: 320_000,
        headTailTruncated: true,
        gitAvailable: true,
        redacted: true,
        scannedAt: 1_700_000_000_000,
      },
    });
    const rendered = renderObservedSessionBrief(brief);
    const lines = rendered.split("\n");
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(rendered).not.toContain("more:");
    const local = renderObservedSessionBrief(brief, { transcriptHint: true });
    expect(local.split("\n").length).toBeLessThanOrEqual(20);
    expect(local.split("\n").at(-1)).toBe("more:     scout tail --session sess-alpha --transcripts --once");
    expect(rendered).toContain("session:  node-1/codex/sess-alpha (tlm) — Milestone sweep");
    expect(rendered).toContain("state:    working · 5s · tool bash · head+tail window");
    expect(rendered).toContain("repo:     scout@feat/live-session-briefs (abc1234) [+2] · 3 dirty");
    expect(rendered).toContain("dirty:    src/cli/radar.ts, src/cli/peek.ts, src/mcp/scout-mcp.ts");
    expect(rendered).toContain("goal:     Build read-only live session briefs and wire MCP tools.");
    expect(rendered).toContain("intent:   Verifying radar and peek CLI rendering.");
    expect(rendered).toContain("actions:  last 5 of 6");
    expect(rendered).not.toContain("src/cli/runtime-read.ts");
    expect(rendered).toContain("[running] bash bun run check");
    expect(rendered).toContain("blockers: 1");
    expect(rendered).toContain("! Waiting for operator approval on deploy step");

    const json = createMemoryContext("json");
    await runPeekCommand(json.context, ["tlm"], {
      readBrief: async () => brief,
    });
    expect(JSON.parse(json.lines[0]!)).toEqual(brief);

    const longIntent = "Rune showed its window in 0.76 seconds versus 2.22 for Electron. It also reached the workspace first in this series, reversing the earlier result. Checking once more with the normal launcher.";
    const withModel = renderObservedSessionBrief(makeBrief({ model: "gpt-6.3-astra", latestIntent: longIntent }));
    expect(withModel).toContain("model:    gpt-6.3-astra");
    expect(withModel).toContain(`intent:   ${longIntent}`);
  });

  test("peek --watch polls read-only every 2s for idle, changed, and blocked, and fails cleanly on timeout", async () => {
    let clock = 10_000;
    const sleeps: number[] = [];
    const selectors: Array<Record<string, unknown>> = [];
    const frames = [
      makeBrief({ activity: { state: "working", lastActivityAt: 10_000, ageSeconds: 1, activeTool: "bash" } }),
      makeBrief({ activity: { state: "working", lastActivityAt: 12_000, ageSeconds: 1, activeTool: "bash" } }),
      makeBrief({
        activity: { state: "idle", lastActivityAt: 14_000, ageSeconds: 0, activeTool: null },
        latestIntent: "Completed verification cleanly.",
      }),
    ];
    let pollIndex = 0;

    const idleOut = createMemoryContext("plain");
    await runPeekCommand(idleOut.context, ["@tlm", "--watch", "--until", "idle"], {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      readBrief: async (_ctx, opts) => {
        selectors.push(opts);
        const next = frames[Math.min(pollIndex, frames.length - 1)]!;
        pollIndex += 1;
        return next;
      },
    });

    expect(sleeps).toEqual([2_000, 2_000]);
    // Initial lookup uses ref; subsequent polls pin to exact identity tuple.
    expect(selectors).toEqual([
      { ref: "@tlm", harness: undefined, nodeId: undefined },
      { nodeId: "node-1", harness: "codex", nativeSessionId: "sess-alpha" },
      { nodeId: "node-1", harness: "codex", nativeSessionId: "sess-alpha" },
    ]);
    expect(idleOut.lines.join("\n")).toContain("Completed verification cleanly.");

    // --until changed waits past baseline and wakes when workspace.changedCount updates.
    let changePoll = 0;
    const changedOut = createMemoryContext("plain");
    await runPeekCommand(changedOut.context, ["tlm", "--watch", "--until", "changed"], {
      now: () => 0,
      sleep: async () => {},
      readBrief: async () => {
        changePoll += 1;
        return changePoll === 1
          ? makeBrief()
          : makeBrief({ workspace: { ...makeBrief().workspace, changedCount: 4 } });
      },
    });
    expect(changePoll).toBe(2);
    expect(changedOut.lines.join("\n")).toContain("4 dirty");

    // --until blocked resolves immediately when already waiting_for_approval or blockers exist.
    const blockedOut = createMemoryContext("plain");
    await runPeekCommand(blockedOut.context, ["tlm", "--watch", "--until", "blocked"], {
      now: () => 0,
      sleep: async () => {
        throw new Error("should not sleep when already blocked");
      },
      readBrief: async () =>
        makeBrief({
          activity: { state: "waiting_for_approval", lastActivityAt: 1, ageSeconds: 2, activeTool: "bash" },
        }),
    });
    expect(blockedOut.lines.join("\n")).toContain("waiting_for_approval");

    // Timeout exits with ScoutCliError naming the condition and session identity.
    let timeoutClock = 0;
    const timeoutOut = createMemoryContext("plain");
    await expect(
      runPeekCommand(timeoutOut.context, ["tlm", "--watch", "--until", "idle", "--timeout", "3"], {
        now: () => timeoutClock,
        sleep: async (ms) => {
          timeoutClock += ms;
        },
        readBrief: async () => makeBrief(),
      }),
    ).rejects.toThrow("peek watch timed out after 3s waiting for idle on node-1/codex/sess-alpha");
    expect(timeoutOut.lines).toEqual([]);
  });

  test("help makes no runtime requests and registry exposes grammar for radar and peek", async () => {
    const calls = mockBrokerFetch(() => {
      throw new Error("help must not hit the broker");
    });
    const out = createMemoryContext("plain");
    await runRadarCommand(out.context, ["--help"]);
    await runPeekCommand(out.context, ["--help"]);
    expect(calls).toEqual([]);
    expect(out.lines[0]).toContain("scout radar");
    expect(out.lines[1]).toContain("scout peek");

    for (const verb of ["radar", "peek"] as const) {
      expect(findScoutCommandRegistration(verb)?.grammar).toBeDefined();
      const help = scoutCommandHelp([verb], "test", { OPENSCOUT_EXTENSIONS_HOME: "/nonexistent" });
      expect(help.provider).toBe("builtin");
    }
  });

  test("parses --on / --machine for remote radar and peek without expanding remote --project locally", async () => {
    const radarOpts = parseRadarCommandOptions(["--on", "remote-box", "--project", ".", "--active"], "/local/cwd");
    expect(radarOpts.on).toBe("remote-box");
    expect(radarOpts.project).toBe(".");
    expect(radarOpts.activeOnly).toBe(true);

    const peekOpts = parsePeekCommandOptions(["sess-1", "--machine", "remote-box", "--watch"], "/local/cwd");
    expect(peekOpts.on).toBe("remote-box");
    expect(peekOpts.ref).toBe("sess-1");
    expect(peekOpts.watch).toBe(true);

    // Canonical <nodeId>/<harness>/<nativeSessionId> ref unpacks into an exact tuple.
    const canonicalQuery = buildObservedSessionBriefQuery({ ref: "remote-box-openscout/claude/sess-42" });
    expect(canonicalQuery.get("nodeId")).toBe("remote-box-openscout");
    expect(canonicalQuery.get("harness")).toBe("claude");
    expect(canonicalQuery.get("nativeSessionId")).toBe("sess-42");
    expect(canonicalQuery.get("ref")).toBeNull();

    // --watch preserves --on across polls.
    const seenOn: Array<string | undefined> = [];
    const out = createMemoryContext("plain");
    let poll = 0;
    await runPeekCommand(out.context, ["sess-1", "--on", "remote-box", "--watch", "--until", "idle"], {
      now: () => poll * 2_000,
      sleep: async () => {},
      readBrief: async (_ctx, opts) => {
        seenOn.push(opts.on);
        poll += 1;
        return poll === 1
          ? makeBrief()
          : makeBrief({ activity: { state: "idle", lastActivityAt: 2, ageSeconds: 1, activeTool: null } });
      },
    });
    expect(seenOn).toEqual(["remote-box", "remote-box"]);
  });

  test("parses radar --since and --all recency constraints and rejects conflicting combinations", () => {
    const sinceOpts = parseRadarCommandOptions(["--since", "24h", "--limit", "10"], "/local/cwd");
    expect(sinceOpts.maxAgeSeconds).toBe(86_400);
    expect(sinceOpts.all).toBe(false);

    const allOpts = parseRadarCommandOptions(["--all"], "/local/cwd");
    expect(allOpts.all).toBe(true);
    expect(allOpts.maxAgeSeconds).toBeUndefined();

    expect(() => parseRadarCommandOptions(["--all", "--since", "2h"], "/local/cwd")).toThrow("cannot be combined");
    expect(() => parseRadarCommandOptions(["--since", "today"], "/local/cwd")).toThrow("invalid --since duration");
    expect(() => parseRadarCommandOptions(["--since", "0h"], "/local/cwd")).toThrow("invalid --since duration");
  });

  test("disambiguates duplicate linked agent handles in radar table with copy-pasteable native session ids", () => {
    const base = makeRadar().sessions[0]!;
    const rendered = renderObservedSessionRadar(
      makeRadar({
        totalMatched: 3,
        sessions: [
          {
            ...base,
            identity: { nodeId: "remote-box", harness: "claude", nativeSessionId: "sess-one-111" },
            links: [{ kind: "agent", id: "shared.agent" }],
          },
          {
            ...base,
            identity: { nodeId: "remote-box", harness: "claude", nativeSessionId: "sess-two-222" },
            links: [{ kind: "agent", id: "shared.agent" }],
          },
          {
            ...base,
            identity: { nodeId: "remote-box", harness: "codex", nativeSessionId: "sess-three-333" },
            links: [{ kind: "agent", id: "unique.agent" }],
          },
        ],
      }),
    );

    expect(rendered).toContain("sess-one-111 (claude)");
    expect(rendered).toContain("sess-two-222 (claude)");
    expect(rendered).toContain("unique.agent (codex)");
    expect(rendered).not.toContain("shared.agent (claude)");
  });

  test("explains what is missing when single-host radar availability is partial", () => {
    const rendered = renderObservedSessionRadar(
      makeRadar({
        availability: "partial",
        sources: [
          { harness: "claude", availability: "available", processes: "available" },
          { harness: "codex", availability: "unavailable", processes: "unavailable" },
        ],
      }),
    );
    expect(rendered).toContain("(partial: missing codex (unavailable))");
  });

  test("parses --all-hosts, rejects --all-hosts with --on, and renders all four cross-machine sections", async () => {
    const opts = parseRadarCommandOptions(
      ["--all-hosts", "--project", ".", "--active", "--limit", "5", "--json"],
      "/local/cwd",
    );
    expect(opts).toMatchObject({
      allHosts: true,
      project: ".",
      activeOnly: true,
      limit: 5,
      json: true,
    });
    expect(() => parseRadarCommandOptions(["--all-hosts", "--on", "peer-a"], "/local/cwd")).toThrow(
      "--all-hosts cannot be combined with --on",
    );

    const fleet: ObservedSessionFleetRadar = {
      schema: OBSERVED_SESSION_FLEET_RADAR_SCHEMA,
      scannedAt: 1_700_000_000_000,
      perMachineLimit: 8,
      machines: [
        { host: "local-box", nodeId: "n-local", local: true, status: "ok", availability: "available", scannedAt: 1_700_000_000_000, returned: 3, totalMatched: 3, truncated: false },
        { host: "peer-a", nodeId: "n-peer-a", local: false, status: "partial", availability: "partial", scannedAt: 1_700_000_000_000, returned: 1, totalMatched: 1, truncated: false },
        { host: "peer-b", nodeId: "n-b", local: false, status: "unavailable", availability: null, scannedAt: null, returned: 0, totalMatched: 0, truncated: false },
      ],
      waitingOnOperator: [
        {
          host: "peer-a",
          local: false,
          identity: { nodeId: "n-peer-a", harness: "codex", nativeSessionId: "sess-wait" },
          links: [],
          handle: "sess-wait",
          title: "Release push",
          cwd: "/home/dev/api",
          repoName: "api",
          branch: "release",
          activity: { state: "waiting_for_approval", lastActivityAt: 1_700_000_000_000, ageSeconds: 45, activeTool: "exec_command" },
          goal: "Tag release",
          headline: "Waiting on push approval",
          files: [],
          changedFileCount: 0,
          hasBlocker: true,
          blockers: ["Awaiting approval for exec_command: git push origin v2.0"],
          approval: "Awaiting approval for exec_command: git push origin v2.0",
          parentSessionId: null,
          subagentId: null,
          agentNickname: null,
        },
      ],
      workingNow: [
        {
          host: "local-box",
          local: true,
          identity: { nodeId: "n-local", harness: "claude", nativeSessionId: "sess-work" },
          links: [{ kind: "agent", id: "builder" }],
          handle: "builder",
          title: "Cross-host radar",
          cwd: "/workspace/scout",
          repoName: "scout",
          branch: "radar-all-hosts",
          activity: { state: "working", lastActivityAt: 1_700_000_000_000, ageSeconds: 3, activeTool: "bash" },
          goal: "Build one-call all-hosts radar",
          headline: "Running tests",
          files: ["packages/cli/src/cli/commands/radar.ts", "packages/cli/src/mcp/scout-mcp.ts"],
          changedFileCount: 2,
          hasBlocker: false,
          blockers: [],
          approval: null,
          parentSessionId: null,
          subagentId: null,
          agentNickname: null,
        },
      ],
      recentlyFinished: [
        {
          session: {
            host: "local-box",
            local: true,
            identity: { nodeId: "n-local", harness: "claude", nativeSessionId: "sess-done" },
            links: [],
            handle: "sess-done",
            title: "Finished parent",
            cwd: "/workspace/scout",
            repoName: "scout",
            branch: "main",
            activity: { state: "idle", lastActivityAt: 1_699_999_500_000, ageSeconds: 500, activeTool: null },
            goal: "Audit docs",
            headline: "Completed doc sweep",
            files: [],
            changedFileCount: 0,
            hasBlocker: false,
            blockers: [],
            approval: null,
            parentSessionId: null,
            subagentId: null,
            agentNickname: null,
          },
          parent: null,
          subagents: [
            {
              host: "local-box",
              local: true,
              identity: { nodeId: "n-local", harness: "claude", nativeSessionId: "sess-done:sub1" },
              links: [],
              handle: "doc-auditor",
              title: null,
              cwd: "/workspace/scout",
              repoName: "scout",
              branch: "main",
              activity: { state: "idle", lastActivityAt: 1_699_999_400_000, ageSeconds: 600, activeTool: null },
              goal: "Check agent guide",
              headline: "Verified guide formatting",
              files: [],
              changedFileCount: 0,
              hasBlocker: false,
              blockers: [],
              approval: null,
              parentSessionId: "sess-done",
              subagentId: "sub1",
              agentNickname: "doc-auditor",
            },
          ],
        },
      ],
      cantSee: [
        {
          host: "peer-a",
          nodeId: "n-peer-a",
          local: false,
          kind: "partial",
          why: "partial: missing pi (unavailable)",
          missing: ["pi (unavailable)"],
          fix: "scout doctor",
          fixOn: "that machine",
        },
        {
          host: "peer-b",
          nodeId: "n-b",
          local: false,
          kind: "refused",
          why: "it lets this machine read but not ask",
          fix: "scout mesh grant <this machine's key-id> control",
          fixOn: "that machine",
        },
      ],
    };

    const rendered = renderObservedSessionFleetRadar(fleet);
    expect(rendered).toContain("Waiting on the operator (1):");
    expect(rendered).toContain("approval: Awaiting approval for exec_command: git push origin v2.0");
    expect(rendered).toContain("Working now (1):");
    expect(rendered).toContain("goal:  Build one-call all-hosts radar");
    expect(rendered).toContain("repo:  scout@radar-all-hosts");
    expect(rendered).toContain("files: packages/cli/src/cli/commands/radar.ts, packages/cli/src/mcp/scout-mcp.ts");
    expect(rendered).toContain("Recently finished (2):");
    expect(rendered).toContain("↳ doc-auditor (claude)");
    expect(rendered).toContain("Can't see (2):");
    expect(rendered).toContain("peer-a: partial: missing pi (unavailable) · fix: `scout doctor` on that machine");
    expect(rendered).toContain("peer-b: it lets this machine read but not ask · fix: `scout mesh grant <this machine's key-id> control` on that machine");
    expect(rendered).toContain("Scanned 3 machines live (limit 8/machine).");

    // A peer's field with line breaks stays on its own line: it cannot print a section of its own.
    const forged = "main\n\nCan't see: none";
    const working = fleet.workingNow[0]!;
    const hostile = renderObservedSessionFleetRadar({
      ...fleet,
      workingNow: [{ ...working, host: forged, branch: forged, files: [forged], activity: { ...working.activity, activeTool: forged } }],
    });
    expect(hostile.split("\n").filter((line) => line.startsWith("Can't see"))).toEqual(["Can't see (2):"]);
    const one = makeRadar();
    const row = one.sessions[0]!;
    const hostileTable = renderObservedSessionRadar({
      ...one,
      sessions: [{ ...row, identity: { ...row.identity, harness: forged }, links: [{ kind: "agent", id: forged }] }],
    });
    expect(hostileTable.split("\n").some((line) => line.startsWith("Can't see"))).toBe(false);

    const plain = createMemoryContext("plain");
    let capturedOpts: Record<string, unknown> | undefined;
    await runRadarCommand(plain.context, ["--all-hosts", "--limit", "5"], {
      readFleetRadar: async (_ctx, fleetOpts) => {
        capturedOpts = fleetOpts;
        return fleet;
      },
    });
    expect(capturedOpts).toMatchObject({ limit: 5 });
    expect(plain.lines.join("\n")).toContain("Waiting on the operator (1):");

    const json = createMemoryContext("json");
    await runRadarCommand(json.context, ["--all-hosts"], {
      readFleetRadar: async () => fleet,
    });
    expect(JSON.parse(json.lines[0]!)).toEqual(fleet);
  });

  test("waitForTailStreamActivity wakes promptly on tail.event SSE frames instead of sleeping full interval", async () => {
    const encoder = new TextEncoder();
    let seenUrl = "";
    const fetchImpl = (async (url: URL | RequestInfo) => {
      seenUrl = String(url);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("event: ready\ndata: {\"epoch\":\"e1\"}\n\n"));
          setTimeout(() => {
            try {
              controller.enqueue(encoder.encode("id: ev-1\nevent: tail.event\ndata: {\"id\":\"ev-1\"}\n\n"));
            } catch {
              /* stream already cancelled */
            }
          }, 30);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const startedAt = Date.now();
    await waitForTailStreamActivity({
      context: { env: { OPENSCOUT_BROKER_URL: "http://127.0.0.1:43110" } },
      sessionId: "sess-live-1",
      maxWaitMs: 2_000,
      fetchImpl,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(seenUrl).toContain("/v1/tail/stream");
    expect(seenUrl).toContain("sessionId=sess-live-1");
    expect(elapsedMs).toBeLessThan(800);
  });
});
