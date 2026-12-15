import { describe, expect, test } from "bun:test";
import {
  briefActionRows,
  extractRadarSessions,
  formatRadarAge,
  normalizeRadarSession,
  sessionHeadline,
  sessionLabel,
  sessionRef,
  sessionState,
} from "./radar-normalize.ts";

describe("Scout Radar MCP App session normalization", () => {
  test("unwraps nested scout.session-radar/v1 rows instead of falling back to generic 'session'", () => {
    const payload = {
      schema: "scout.session-radar/v1",
      scannedAt: Date.now(),
      nodeId: "arts-mini-openscout",
      sessions: [
        {
          identity: {
            nodeId: "arts-mini-openscout",
            harness: "antigravity",
            nativeSessionId: "88e196af-2b7b-4da7-8933-ec3b54c7d5ed",
          },
          links: [],
          title: "Taste library and MCP QA",
          cwd: "/Users/art/dev/openscout",
          repoName: "openscout",
          branch: "main",
          activity: {
            state: "working",
            lastActivityAt: Date.now() - 45_000,
            ageSeconds: 45,
            activeTool: "scua_act",
          },
          headline: "Tested Scout MCP live inside Claude Desktop",
          changedFileCount: 3,
          hasBlocker: false,
        },
        {
          identity: {
            nodeId: "arts-mini-openscout",
            harness: "claude",
            nativeSessionId: "sess-blocked-1",
          },
          links: [{ kind: "agent", id: "opus.taste-doctrine" }],
          title: null,
          cwd: "/Users/art/dev/openscout/scout-apps-taste-doctrine",
          repoName: "scout-apps-taste-doctrine",
          branch: "design/taste-doctrine",
          activity: {
            state: "waiting_for_approval",
            lastActivityAt: Date.now() - 180_000,
            ageSeconds: 180,
            activeTool: "Bash",
          },
          headline: null,
          changedFileCount: 1,
          hasBlocker: true,
          blockers: ["Awaiting approval for Bash"],
        },
        {
          identity: {
            nodeId: "arts-mini-openscout",
            harness: "codex",
            nativeSessionId: "sess-idle-2",
          },
          links: [],
          title: "Check PR 3129",
          cwd: "/Users/art/dev/openscout/scout-apps",
          repoName: "scout-apps",
          branch: "main",
          activity: {
            state: "idle",
            lastActivityAt: null,
            ageSeconds: 600,
            activeTool: null,
          },
          headline: null,
          changedFileCount: 0,
          hasBlocker: false,
        },
      ],
    };

    const { waiting, working, recent } = extractRadarSessions(payload);
    expect(working).toHaveLength(1);
    expect(waiting).toHaveLength(1);
    expect(recent).toHaveLength(1);

    const liveRow = working[0]!;
    expect(sessionRef(liveRow)).toBe("arts-mini-openscout/antigravity/88e196af-2b7b-4da7-8933-ec3b54c7d5ed");
    expect(sessionLabel(liveRow)).toBe("antigravity · openscout");
    expect(sessionState(liveRow)).toBe("working");
    expect(sessionHeadline(liveRow)).toBe("Tested Scout MCP live inside Claude Desktop");
    expect(liveRow.host).toBe("arts-mini-openscout");
    expect(formatRadarAge(liveRow.updatedAt, liveRow.ageSeconds)).toMatch(/^\d+s$/);

    const blockedRow = waiting[0]!;
    expect(sessionRef(blockedRow)).toBe("arts-mini-openscout/claude/sess-blocked-1");
    expect(sessionLabel(blockedRow)).toBe("opus.taste-doctrine");
    expect(sessionHeadline(blockedRow)).toBe("scout-apps-taste-doctrine (design/taste-doctrine)");

    const idleRow = recent[0]!;
    expect(sessionLabel(idleRow)).toBe("codex · scout-apps");
    expect(sessionHeadline(idleRow)).toBe("Check PR 3129");
    expect(formatRadarAge(idleRow.updatedAt, idleRow.ageSeconds)).toBe("10m");
  });

  test("unwraps scout.session-fleet-radar/v1 recentlyFinished groups and approvals", () => {
    const fleetPayload = {
      schema: "scout.session-fleet-radar/v1",
      scannedAt: Date.now(),
      waitingOnOperator: [
        {
          host: "build-host",
          local: false,
          identity: { nodeId: "build-host", harness: "claude", nativeSessionId: "f-wait" },
          links: [],
          handle: "claude.build",
          title: null,
          cwd: "/srv/scout",
          repoName: "scout",
          branch: "main",
          activity: { state: "waiting_for_approval", lastActivityAt: Date.now() - 120_000, ageSeconds: 120, activeTool: null },
          goal: "Run release check",
          headline: null,
          files: [],
          changedFileCount: 0,
          hasBlocker: true,
          blockers: [],
          approval: "Allow Bash: bun test",
          parentSessionId: null,
          subagentId: null,
          agentNickname: null,
        },
      ],
      workingNow: [],
      recentlyFinished: [
        {
          session: {
            host: "arts-mini",
            local: true,
            identity: { nodeId: "arts-mini", harness: "codex", nativeSessionId: "f-done-parent" },
            links: [],
            handle: "codex.main",
            title: "Finished parent",
            cwd: "/Users/art/dev/openscout/scout",
            repoName: "scout",
            branch: "main",
            activity: { state: "idle", lastActivityAt: Date.now() - 300_000, ageSeconds: 300, activeTool: null },
            goal: null,
            headline: "Merged PR #3129",
            files: [],
            changedFileCount: 2,
            hasBlocker: false,
            blockers: [],
            approval: null,
            parentSessionId: null,
            subagentId: null,
            agentNickname: "Builder",
          },
          parent: null,
          subagents: [
            {
              host: "arts-mini",
              local: true,
              identity: { nodeId: "arts-mini", harness: "claude", nativeSessionId: "f-done-sub" },
              links: [],
              handle: "claude.sub",
              title: "Subagent verify",
              cwd: "/Users/art/dev/openscout/scout",
              repoName: "scout",
              branch: "main",
              activity: { state: "idle", lastActivityAt: Date.now() - 240_000, ageSeconds: 240, activeTool: null },
              goal: null,
              headline: "Verified tests",
              files: [],
              changedFileCount: 0,
              hasBlocker: false,
              blockers: [],
              approval: null,
              parentSessionId: "f-done-parent",
              subagentId: "sub-1",
              agentNickname: null,
            },
          ],
        },
      ],
    };

    const { waiting, working, recent } = extractRadarSessions(fleetPayload);
    expect(waiting).toHaveLength(1);
    expect(working).toHaveLength(0);
    expect(recent).toHaveLength(2);

    expect(sessionLabel(waiting[0]!)).toBe("claude.build");
    expect(waiting[0]!.blockers).toContain("Allow Bash: bun test");
    expect(sessionLabel(recent[0]!)).toBe("Builder");
    expect(sessionHeadline(recent[0]!)).toBe("Merged PR #3129");
    expect(sessionRef(recent[1]!)).toBe("arts-mini/claude/f-done-sub");
  });

  test("preserves legacy flat RadarSession objects", () => {
    const flat = normalizeRadarSession({
      ref: "legacy-1",
      linkedAgentId: "scout.local",
      state: "working",
      headline: "Indexing docs",
      updatedAt: Date.now() - 15_000,
    });
    expect(sessionRef(flat)).toBe("legacy-1");
    expect(sessionLabel(flat)).toBe("scout.local");
    expect(sessionState(flat)).toBe("working");
    expect(sessionHeadline(flat)).toBe("Indexing docs");
  });
});

describe("Peek activity", () => {
  test("compacts repeated tool-only events without swallowing status transitions or distinct targets", () => {
    const command = { kind: "command", tool: "Bash", status: "ok" };
    const rows = briefActionRows([
      ...Array(6).fill(command), { ...command, status: "failed" },
      { ...command, target: "bun test" }, { ...command, target: "bun run check", summary: "Bash" }, command,
    ]);
    expect(rows.map(({ text, count, status }) => [text, count, status])).toEqual([
      ["Bash", 6, "ok"], ["Bash", 1, "failed"], ["bun test", 1, "ok"], ["bun run check", 1, "ok"], ["Bash", 1, "ok"],
    ]);
    expect(rows.map(row => row.detailed)).toEqual([false, false, true, true, false]);
  });

  test("keeps operations by different tools on the same file separate", () => {
    const action = { kind: "tool_call", target: "schema.ts", status: "completed" };
    const rows = briefActionRows([{ ...action, tool: "Read" }, { ...action, tool: "Write" }]);
    expect(rows.map(row => row.tool)).toEqual(["Read", "Write"]);
  });

  test("retains human summaries and legacy strings, skipping empty entries", () => {
    expect(briefActionRows([null, {}, " ", "Updated schema", { tool: "Bash", target: "bun test", summary: "Checked eviction" }])
      .map(row => row.text)).toEqual(["Updated schema", "Checked eviction"]);
  });
});
