import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ObservedSessionRadar } from "@openscout/protocol";

import type { ScoutBrokerSnapshot } from "../../lib/core/broker/transport.ts";
import { createScoutCommandContext } from "../context.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import {
  buildOsc2TitleSequence,
  formatTerminalBadge,
  formatTerminalTabTitle,
  renderHereCommandHelp,
  runHereCommand,
  shortSessionTag,
  type ScoutHereReport,
} from "./here.ts";

describe("here pure formatting helpers", () => {
  test("shortSessionTag takes trailing 6 alnum chars so UUIDv7 sessions stay distinct", () => {
    expect(shortSessionTag("019d6a12-4c8b-7123-89ab-cdef12345678")).toBe("#345678");
    expect(shortSessionTag("019d6a12-4c8b-7124-89ab-cdef1299aabb")).toBe("#99aabb");
    expect(shortSessionTag("session:codex:session-mu79evpc-kxbokv")).toBe("#kxbokv");
    expect(shortSessionTag("")).toBeNull();
  });

  test("formatTerminalBadge covers Ghostty, Rex, tmux, herdr, tty, and headless", () => {
    const empty = {
      app: null,
      tty: null,
      tmuxPane: null,
      tmuxSession: null,
      rexBlock: null,
      rexWindow: null,
      herdrSession: null,
      herdrPane: null,
      harnessProcess: null,
    };
    expect(formatTerminalBadge({ ...empty, app: "Ghostty", tty: "ttys004" })).toBe("Ghostty · ttys004");
    expect(formatTerminalBadge({ ...empty, app: "Rex", rexBlock: "blk_1", rexWindow: "2" })).toBe("Rex · win 2");
    expect(formatTerminalBadge({ ...empty, app: "Ghostty", tmuxPane: "%7", tmuxSession: "work" })).toBe("tmux work %7 · Ghostty");
    expect(formatTerminalBadge({ ...empty, herdrSession: "main", herdrPane: "p3" })).toBe("herdr main / p3");
    expect(formatTerminalBadge({ ...empty, tty: "ttys009" })).toBe("terminal ttys009");
    expect(formatTerminalBadge(empty)).toBe("headless");
  });

  test("formatTerminalTabTitle and buildOsc2TitleSequence strip control chars and bound length", () => {
    const title = formatTerminalTabTitle({
      label: "terminal\u0007-session-matching-feature-branch-with-a-very-long-name",
      shortId: "#c23189",
    });
    expect(title.length).toBeLessThanOrEqual(48);
    expect(title.endsWith("· #c23189")).toBe(true);
    expect(buildOsc2TitleSequence(title)).toBe(`\u001b]2;${title}\u0007`);
  });

  test("here is read-only and never triggers broker auto-restart", () => {
    expect(shouldEnsureBrokerUptodateForCommand("here")).toBe(false);
  });
});

describe("here command", () => {
  test("prints help without hitting runtime", async () => {
    const lines: string[] = [];
    const context = createScoutCommandContext({
      cwd: "/tmp",
      env: {},
      stdout: (line) => lines.push(line),
      stderr: () => undefined,
      isTty: false,
    });
    await runHereCommand(context, ["--help"]);
    expect(lines.join("\n")).toBe(renderHereCommandHelp());
    expect(lines.join("\n")).toContain("Usage: scout here");
  });

  test("matches current env session, applies OSC title, opens URL, and emits JSON", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "openscout-here-"));
    try {
      const lines: string[] = [];
      const appliedTitles: string[] = [];
      const openedUrls: string[] = [];
      const sessionId = "019d6a12-4c8b-7123-89ab-cdef12345678";

      const snapshot = {
        nodes: {
          "node-1": { id: "node-1", name: "workstation", hostName: "workstation", brokerUrl: "http://127.0.0.1:43110" },
        },
        actors: {},
        agents: {},
        endpoints: {
          "ep-1": {
            id: "ep-1",
            agentId: "scout.worker.workstation",
            nodeId: "node-1",
            harness: "codex",
            transport: "codex_app_server",
            state: "active",
            sessionId,
            cwd,
            projectRoot: cwd,
            metadata: { nativeSessionId: sessionId, liveTty: "ttys004" },
          },
        },
        conversations: {},
        messages: {},
        flights: {
          "flt-1": {
            id: "flt-1",
            targetAgentId: "scout.worker.workstation",
            state: "running",
            startedAt: 1000,
            summary: "Wiring terminal match",
          },
        },
      } as unknown as ScoutBrokerSnapshot;

      const radar: ObservedSessionRadar = {
        schema: "scout.session-radar/v1",
        nodeId: "node-1",
        scannedAt: 2000,
        availability: "available",
        totalMatched: 1,
        truncated: false,
        sessions: [
          {
            identity: { nodeId: "node-1", harness: "codex", nativeSessionId: sessionId },
            links: [],
            title: "Terminal match polish",
            cwd,
            repoName: "scout",
            branch: "feat/terminal-session-match",
            activity: { state: "working", lastActivityAt: 2000, ageSeconds: 1, activeTool: null },
            headline: "Wiring terminal match",
            changedFileCount: 2,
            hasBlocker: false,
          },
        ],
      };

      const context = createScoutCommandContext({
        cwd,
        env: {
          TERM_PROGRAM: "ghostty",
          CODEX_THREAD_ID: sessionId,
        },
        stdout: (line) => lines.push(line),
        stderr: () => undefined,
        outputMode: "json",
        isTty: true,
      });

      await runHereCommand(context, ["--title", "--open", "--json"], {
        pid: 4200,
        readProcessTable: async () => "4100 1 s004 codex\n4200 4100 s004 bun scout here\n",
        readSnapshot: async () => ({ ok: true, snapshot }),
        readRadar: async () => radar,
        applyOscTitle: async (seq) => {
          appliedTitles.push(seq);
          return true;
        },
        openUrl: async (url) => {
          openedUrls.push(url);
          return true;
        },
      });

      const report = JSON.parse(lines.join("\n")) as ScoutHereReport;
      expect(report.matched).toBe(true);
      expect(report.matchedBy).toBe("env");
      expect(report.shortId).toBe("#345678");
      expect(report.terminal.badge).toBe("Ghostty · ttys004");
      expect(report.session?.title).toBe("Terminal match polish");
      expect(report.session?.sessionRef).toBe(`session:codex:${sessionId}`);
      expect(report.activeFlight).toEqual({
        flightId: "flt-1",
        state: "running",
        summary: "Wiring terminal match",
      });
      expect(report.tabTitle).toBe("Terminal match polish · #345678");
      expect(report.titleApplied).toBe(true);
      expect(report.opened).toBe(true);
      expect(appliedTitles).toEqual([`\u001b]2;Terminal match polish · #345678\u0007`]);
      expect(openedUrls).toEqual([
        `http://127.0.0.1:43120/sessions/${encodeURIComponent(`session:codex:${sessionId}`)}`,
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("never guesses when multiple active observed sessions share the same directory", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "openscout-here-ambiguous-"));
    try {
      const lines: string[] = [];
      const radar: ObservedSessionRadar = {
        schema: "scout.session-radar/v1",
        nodeId: "node-1",
        scannedAt: 2000,
        availability: "available",
        totalMatched: 2,
        truncated: false,
        sessions: [
          {
            identity: { nodeId: "node-1", harness: "claude", nativeSessionId: "sess-aaa111" },
            links: [],
            title: "Session A",
            cwd,
            repoName: "scout",
            branch: "main",
            activity: { state: "working", lastActivityAt: 2000, ageSeconds: 1, activeTool: null },
            headline: "A",
            changedFileCount: 0,
            hasBlocker: false,
          },
          {
            identity: { nodeId: "node-1", harness: "codex", nativeSessionId: "sess-bbb222" },
            links: [],
            title: "Session B",
            cwd,
            repoName: "scout",
            branch: "main",
            activity: { state: "working", lastActivityAt: 2000, ageSeconds: 1, activeTool: null },
            headline: "B",
            changedFileCount: 0,
            hasBlocker: false,
          },
        ],
      };

      const context = createScoutCommandContext({
        cwd,
        env: { TERM_PROGRAM: "Apple_Terminal" },
        stdout: (line) => lines.push(line),
        stderr: () => undefined,
        outputMode: "json",
        isTty: false,
      });

      await runHereCommand(context, ["--json"], {
        pid: 5100,
        readProcessTable: async () => "5100 1 s012 bun scout here\n",
        readSnapshot: async () => ({ ok: false, reason: "snapshot_read_failed", detail: "offline" }),
        readRadar: async () => radar,
      });

      const report = JSON.parse(lines.join("\n")) as ScoutHereReport;
      expect(report.matched).toBe(false);
      expect(report.matchedBy).toBe("unmatched");
      expect(report.ambiguousCwdSessions).toBe(2);
      expect(report.terminal.badge).toBe("Terminal · ttys012");
      expect(report.note).toContain("2 active sessions share this directory");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
