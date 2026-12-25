import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  extractCommandBin,
  normalizeToolName,
  projectRootSuffixes,
  queryToolUseIndex,
  SQLiteToolUseIndex,
  ToolUseQueryResultSchema,
  ToolUseSummaryResultSchema,
  type ToolUseSessionRoot,
} from "./index.js";
import { TOOL_USE_PROJECT_SQL } from "./store.js";

function withTempWorkspace(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "scout-tool-use-index-test-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readExactRawSlice(path: string, offset: number, length: number): string {
  const buf = readFileSync(path);
  return buf.subarray(offset, offset + length).toString("utf8");
}

describe("tool-use extraction helpers", () => {
  test("extracts MCP server names across standard and Antigravity call_mcp_tool wrappers", () => {
    expect(normalizeToolName("mcp__scout__ask")).toEqual({
      toolName: "mcp__scout__ask",
      mcpServer: "scout",
    });
    expect(normalizeToolName("mcp__scout-antigravity_scout-chat-hosted__chat_post")).toEqual({
      toolName: "mcp__scout-antigravity_scout-chat-hosted__chat_post",
      mcpServer: "scout-antigravity_scout-chat-hosted",
    });
    expect(normalizeToolName("default_api:call_mcp_tool", {
      ServerName: "scout",
      ToolName: "invocations_wait",
      Arguments: { invocationId: "inv_1" },
    })).toEqual({
      toolName: "mcp__scout__invocations_wait",
      mcpServer: "scout",
    });
    expect(normalizeToolName("functions.exec_command")).toEqual({
      toolName: "exec_command",
      mcpServer: null,
    });
    expect(normalizeToolName("Read")).toEqual({
      toolName: "Read",
      mcpServer: null,
    });
  });

  test("extracts command_bin cleanly while stripping env vars, shell wrappers, and cd preludes", () => {
    expect(extractCommandBin("Bash", null, { command: "git status -sb" })).toBe("git");
    expect(extractCommandBin("Bash", null, { command: "/usr/local/bin/rg --files src" })).toBe("rg");
    expect(extractCommandBin("Bash", null, { command: "cd /workspace/app && bun test" })).toBe("bun");
    expect(extractCommandBin("Bash", null, {
      command: "API_TOKEN=supersecret123 NODE_ENV=test claude -p 'hello'",
    })).toBe("claude");
    expect(extractCommandBin("run_command", null, {
      CommandLine: "env FOO=bar timeout 30 codex exec 'review diff'",
    })).toBe("codex");
    expect(extractCommandBin("exec_command", null, {
      cmd: ["/bin/zsh", "-lc", "cd /workspace/repo && scout ask --harness codex 'check tests'"],
    })).toBe("scout");
    expect(extractCommandBin("local_shell_call", null, {
      action: { type: "exec", command: ["bash", "-lc", "grok --prompt test"] },
    })).toBe("grok");
    expect(extractCommandBin("exec", null, `await tools.exec_command({ cmd: "cd /workspace/repo && scout who" });`)).toBe("scout");
    // Non-shell tools never emit command_bin.
    expect(extractCommandBin("Read", null, { file_path: "/workspace/repo/README.md" })).toBeNull();
    expect(extractCommandBin("mcp__scout__ask", "scout", { command: "git status" })).toBeNull();
  });
});

describe("SQLiteToolUseIndex", () => {
  test("indexes multi-harness fixtures with exact rawRef byte offsets, revealed preference, and graceful malformed-line skipping", () => {
    withTempWorkspace((dir) => {
      const nowMs = Date.parse("2026-12-14T18:00:00.000Z");
      const claudeRoot = join(dir, "claude-projects");
      const codexRoot = join(dir, "codex-sessions");
      const agyRoot = join(dir, "antigravity-brain");
      const kimiRoot = join(dir, "kimi-sessions");
      const grokRoot = join(dir, "grok-sessions");
      const indexPath = join(dir, "tool-use-index.sqlite");

      mkdirSync(join(claudeRoot, "proj-a"), { recursive: true });
      mkdirSync(join(codexRoot, "2026", "12", "14"), { recursive: true });
      mkdirSync(join(agyRoot, "11111111-2222-3333-4444-555555555555", ".system_generated", "logs"), { recursive: true });
      mkdirSync(join(kimiRoot, "session_kimi_1", "agents", "main"), { recursive: true });
      mkdirSync(join(grokRoot, "grok_sess_1"), { recursive: true });

      // Claude fixture: includes multi-byte UTF-8 line before tool calls, parallel tool_use blocks,
      // tool_result error tracking, Scout MCP call, and raw CLI call with secret-looking env var.
      const claudeFile = join(claudeRoot, "proj-a", "claude-sess-1.jsonl");
      const claudeLines = [
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-14T10:00:00.000Z",
          sessionId: "claude-sess-1",
          cwd: "/workspace/openscout",
          message: { role: "user", content: "Check status — 日本語 🚀 café" },
        }),
        "{not valid json truncated line",
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-14T10:01:00.000Z",
          sessionId: "claude-sess-1",
          cwd: "/workspace/openscout",
          message: {
            model: "claude-opus-4-5",
            content: [
              { type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "/workspace/openscout/README.md" } },
              { type: "tool_use", id: "tu_2", name: "mcp__scout__ask", input: { to: "codex", message: "review PR" } },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-14T10:01:05.000Z",
          sessionId: "claude-sess-1",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "tu_1", content: "ok", is_error: false },
              { type: "tool_result", tool_use_id: "tu_2", content: "boom", is_error: true },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-14T10:02:00.000Z",
          sessionId: "claude-sess-1",
          message: {
            model: "claude-opus-4-5",
            content: [
              { type: "tool_use", id: "tu_3", name: "Bash", input: { command: "OPENAI_API_KEY=sk-1234567890abcdef1234567890 codex exec 'check'" } },
              { type: "tool_use", id: "tu_4", name: "Bash", input: { command: "cd /workspace/openscout && scout ask --to reviewer 'check diff'" } },
            ],
          },
        }),
      ];
      writeFileSync(claudeFile, `${claudeLines.join("\n")}\n`, "utf8");

      // Codex fixture: session_meta, function_call (exec_command), custom_tool_call (apply_patch), mcp_tool_call
      const codexFile = join(codexRoot, "2026", "12", "14", "rollout-1.jsonl");
      const codexLines = [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-14T11:00:00.000Z",
          payload: { id: "codex-sess-1", cwd: "/workspace/openscout", model: "gpt-5.3-codex" },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-14T11:01:00.000Z",
          payload: {
            type: "function_call",
            call_id: "call_1",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: ["/bin/zsh", "-lc", "git status -sb"] }),
          },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-14T11:01:10.000Z",
          payload: {
            type: "function_call",
            call_id: "call_2",
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "claude -p 'compare plan'" }),
          },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-14T11:01:20.000Z",
          payload: {
            type: "mcp_tool_call",
            call_id: "call_3",
            server: "scout",
            tool: "invocations_wait",
            arguments: { invocationId: "inv_99" },
          },
        }),
      ];
      writeFileSync(codexFile, `${codexLines.join("\n")}\n`, "utf8");

      // Antigravity fixture: PLANNER_RESPONSE with JSON-encoded arg strings (exact real transcript.jsonl format!)
      const agyFile = join(agyRoot, "11111111-2222-3333-4444-555555555555", ".system_generated", "logs", "transcript.jsonl");
      const agyLines = [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-13T15:00:00.000Z",
          tool_calls: [
            { id: "agy_1", name: "default_api:run_command", args: { CommandLine: JSON.stringify("bun test") } },
            {
              id: "agy_2",
              name: "default_api:call_mcp_tool",
              args: {
                ServerName: JSON.stringify("scout"),
                ToolName: JSON.stringify("ask"),
                Arguments: JSON.stringify({ to: "opus", message: "audit" }),
              },
            },
          ],
        }),
      ];
      writeFileSync(agyFile, `${agyLines.join("\n")}\n`, "utf8");

      // Kimi fixture
      const kimiFile = join(kimiRoot, "session_kimi_1", "agents", "main", "wire.jsonl");
      writeFileSync(
        join(kimiRoot, "session_kimi_1", "state.json"),
        JSON.stringify({ cwd: "/workspace/kimi-app", title: "Kimi run" }),
        "utf8",
      );
      const kimiLines = [
        JSON.stringify({
          type: "context.append_loop_event",
          time: Date.parse("2026-12-12T09:00:00.000Z") / 1000,
          event: { type: "tool.call", toolCallId: "k1", name: "Shell", args: { command: "grok --version" } },
        }),
      ];
      writeFileSync(kimiFile, `${kimiLines.join("\n")}\n`, "utf8");

      // Grok fixture
      const grokFile = join(grokRoot, "grok_sess_1", "updates.jsonl");
      const grokLines = [
        JSON.stringify({
          timestamp: "2026-12-11T08:00:00.000Z",
          params: {
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "g1",
              title: "Read",
              rawInput: { file_path: "/workspace/grok-app/index.ts" },
            },
          },
        }),
      ];
      writeFileSync(grokFile, `${grokLines.join("\n")}\n`, "utf8");

      // Set recent mtimes so all files fall inside the 30-day window.
      const recentDate = new Date(nowMs - 60_000);
      for (const f of [claudeFile, codexFile, agyFile, kimiFile, grokFile]) {
        utimesSync(f, recentDate, recentDate);
      }

      const roots: ToolUseSessionRoot[] = [
        { harness: "claude", root: claudeRoot },
        { harness: "codex", root: codexRoot },
        { harness: "antigravity", root: agyRoot },
        { harness: "kimi", root: kimiRoot },
        { harness: "grok", root: grokRoot },
      ];

      const result = queryToolUseIndex(
        { since: "30d", includeCalls: true, indexPath },
        { roots, nowMs },
      );

      // Strict Zod validation passes.
      expect(() => ToolUseQueryResultSchema.parse(result)).not.toThrow();

      // 4 (claude) + 3 (codex) + 2 (antigravity) + 1 (kimi) + 1 (grok) = 11 total tool calls
      expect(result.totals.calls).toBe(11);
      expect(result.totals.distinctSessions).toBe(5);
      expect(result.totals.distinctHarnesses).toBe(5);
      expect(result.index.discoveredFiles).toBe(5);
      expect(result.index.indexedFiles).toBe(5);
      expect(result.index.skippedUnchangedFiles).toBe(0);
      expect(result.index.malformedLines).toBe(1);

      // Every single rawRef byte slice resolves to the EXACT raw JSON line on disk!
      for (const call of result.calls) {
        const rawLine = readExactRawSlice(call.rawRef.path, call.rawRef.byteOffset, call.rawRef.byteLength);
        expect(call.rawRef.byteStart).toBe(call.rawRef.byteOffset);
        expect(call.rawRef.byteEnd).toBe(call.rawRef.byteOffset + call.rawRef.byteLength);
        const parsedLine = JSON.parse(rawLine) as Record<string, unknown>;
        expect(typeof parsedLine).toBe("object");
        expect(parsedLine).not.toBeNull();
      }

      // Verify Claude status tracking from tool_result lines.
      const claudeRead = result.calls.find((c) => c.harness === "claude" && c.toolName === "Read");
      const claudeAsk = result.calls.find((c) => c.harness === "claude" && c.toolName === "mcp__scout__ask");
      expect(claudeRead?.status).toBe("ok");
      expect(claudeAsk?.status).toBe("error");
      expect(claudeRead?.rawRef.line).toBe(3);

      // Verify secret redaction in summary and clean command_bin extraction.
      const codexViaClaude = result.calls.find((c) => c.harness === "claude" && c.commandBin === "codex");
      expect(codexViaClaude).toBeDefined();
      expect(codexViaClaude?.commandBin).toBe("codex");
      expect(codexViaClaude?.summary ?? "").not.toContain("sk-1234567890abcdef1234567890");

      // Verify revealed preference numbers:
      // Scout MCP: claude mcp__scout__ask (1) + codex mcp__scout__invocations_wait (1) + agy mcp__scout__ask (1) = 3
      // Scout CLI: claude Bash(`scout ask ...`) = 1
      // Scout Total = 4
      // Raw harness CLI: claude->codex (1) + codex->claude (1) + kimi->grok (1) = 3
      expect(result.revealedPreference.scoutMcpCalls).toBe(3);
      expect(result.revealedPreference.scoutCliCalls).toBe(1);
      expect(result.revealedPreference.scoutTotalCalls).toBe(4);
      expect(result.revealedPreference.rawHarnessCliCalls).toBe(3);
      expect(result.revealedPreference.scoutSharePct).toBe(57.1);

      // Verify group-by modes.
      const byMcp = queryToolUseIndex(
        { since: "30d", groupBy: "mcp_server", indexPath },
        { roots, nowMs },
      );
      expect(byMcp.groups).toHaveLength(1);
      expect(byMcp.groups[0]?.key).toBe("scout");
      expect(byMcp.groups[0]?.count).toBe(3);
      expect(byMcp.groups[0]?.samples.length).toBeGreaterThan(0);

      const byBin = queryToolUseIndex(
        { since: "30d", groupBy: "command_bin", indexPath },
        { roots, nowMs },
      );
      expect(byBin.groups.map((g) => g.key).sort()).toEqual(["bun", "claude", "codex", "git", "grok", "scout"]);

      const byDay = queryToolUseIndex(
        { since: "30d", groupBy: "day", indexPath },
        { roots, nowMs },
      );
      expect(byDay.groups.map((g) => g.key)).toEqual([
        "2026-12-14",
        "2026-12-13",
        "2026-12-12",
        "2026-12-11",
      ]);

      // Verify compact summary schema.
      const index = new SQLiteToolUseIndex({ indexPath });
      try {
        const summary = index.summary({ since: "30d" }, { roots, nowMs });
        expect(() => ToolUseSummaryResultSchema.parse(summary)).not.toThrow();
        expect(summary.totals.calls).toBe(11);
        expect(summary.byHarness).toHaveLength(5);
      } finally {
        index.close();
      }
    });
  });

  test("incremental sync skips unchanged files and appends newly written JSONL lines by byte offset", () => {
    withTempWorkspace((dir) => {
      const nowMs = Date.parse("2026-12-14T18:00:00.000Z");
      const claudeRoot = join(dir, "claude");
      const indexPath = join(dir, "tool-use-index.sqlite");
      mkdirSync(join(claudeRoot, "repo"), { recursive: true });

      const filePath = join(claudeRoot, "repo", "sess-inc.jsonl");
      const line1 = JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-14T12:00:00.000Z",
        sessionId: "sess-inc",
        cwd: "/workspace/repo",
        message: {
          model: "claude-sonnet-4-5",
          content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }],
        },
      });
      writeFileSync(filePath, `${line1}\n`, "utf8");
      const t1 = new Date(nowMs - 120_000);
      utimesSync(filePath, t1, t1);

      const roots: ToolUseSessionRoot[] = [{ harness: "claude", root: claudeRoot }];

      // 1. Initial sync indexes the file once.
      const first = queryToolUseIndex({ since: "30d", includeCalls: true, indexPath }, { roots, nowMs });
      expect(first.totals.calls).toBe(1);
      expect(first.index.indexedFiles).toBe(1);
      expect(first.index.skippedUnchangedFiles).toBe(0);
      expect(first.index.appendedFiles).toBe(0);

      // 2. Second query with unchanged file skips it completely (0 re-parses!).
      const second = queryToolUseIndex({ since: "30d", includeCalls: true, indexPath }, { roots, nowMs });
      expect(second.totals.calls).toBe(1);
      expect(second.index.indexedFiles).toBe(0);
      expect(second.index.skippedUnchangedFiles).toBe(1);
      expect(second.index.indexedCalls).toBe(0);

      // 3. Append a new line -> incremental byte-offset append picks up ONLY the new line!
      const line2 = JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-14T12:05:00.000Z",
        sessionId: "sess-inc",
        message: {
          content: [{ type: "tool_use", id: "t2", name: "Grep", input: { pattern: "TODO" } }],
        },
      });
      appendFileSync(filePath, `${line2}\n`, "utf8");
      const t2 = new Date(nowMs - 60_000);
      utimesSync(filePath, t2, t2);

      const third = queryToolUseIndex({ since: "30d", includeCalls: true, indexPath }, { roots, nowMs });
      expect(third.totals.calls).toBe(2);
      expect(third.index.appendedFiles).toBe(1);
      expect(third.index.reindexedFiles).toBe(0);
      expect(third.index.indexedCalls).toBe(1);

      const grepCall = third.calls.find((c) => c.toolName === "Grep");
      expect(grepCall).toBeDefined();
      expect(grepCall?.rawRef.line).toBe(2);
      expect(grepCall?.model).toBe("claude-sonnet-4-5");
      expect(grepCall?.projectRoot).toBe("/workspace/repo");
      expect(
        readExactRawSlice(grepCall!.rawRef.path, grepCall!.rawRef.byteOffset, grepCall!.rawRef.byteLength),
      ).toBe(line2);
    });
  });

  test("EXPLAIN QUERY PLAN verifies zero full-table scans on all hot queries", () => {
    withTempWorkspace((dir) => {
      const nowMs = Date.parse("2026-12-14T18:00:00.000Z");
      const claudeRoot = join(dir, "claude");
      const indexPath = join(dir, "tool-use-index.sqlite");
      mkdirSync(join(claudeRoot, "repo"), { recursive: true });

      const filePath = join(claudeRoot, "repo", "sess-plan.jsonl");
      const lines: string[] = [];
      for (let i = 0; i < 40; i += 1) {
        lines.push(JSON.stringify({
          type: "assistant",
          timestamp: new Date(nowMs - i * 60_000).toISOString(),
          sessionId: `sess-${i % 5}`,
          message: {
            content: [
              { type: "tool_use", id: `c_${i}`, name: i % 2 === 0 ? "Bash" : "mcp__scout__ask", input: { command: "git status" } },
            ],
          },
        }));
      }
      writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
      const t = new Date(nowMs - 10_000);
      utimesSync(filePath, t, t);

      const index = new SQLiteToolUseIndex({ indexPath });
      try {
        index.sync({ sinceMs: nowMs - 30 * 86_400_000, roots: [{ harness: "claude", root: claudeRoot }] });
        const plans = index.explainHotQueryPlans({
          sinceMs: nowMs - 30 * 86_400_000,
          untilMs: nowMs,
          toolName: "Bash",
          harness: "claude",
          mcpServer: "scout",
          commandBin: "git",
          sessionId: "sess-1",
        });

        expect(plans.length).toBeGreaterThanOrEqual(8);
        for (const plan of plans) {
          expect(plan.hasTableScan, `${plan.name}: ${plan.details.join(" | ")}`).toBe(false);
        }
      } finally {
        index.close();
      }
    });
  });

  test("--project matches a root or a tail after one of its slashes, exactly and case-sensitively, by index", () => {
    withTempWorkspace((dir) => {
      const nowMs = Date.parse("2026-12-14T18:00:00.000Z");
      const claudeRoot = join(dir, "claude");
      const indexPath = join(dir, "tool-use-index.sqlite");
      mkdirSync(join(claudeRoot, "repo"), { recursive: true });
      const cwds = ["/w/openscout/scout", "/w/Sources/Scout", "/w/openscout/scout-apps", "/w/my_scout"];
      cwds.forEach((cwd, i) => {
        const filePath = join(claudeRoot, "repo", `sess-${i}.jsonl`);
        writeFileSync(filePath, `${JSON.stringify({
          type: "assistant",
          timestamp: new Date(nowMs - (i + 1) * 60_000).toISOString(),
          sessionId: `sess-${i}`,
          cwd,
          message: { content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: { file_path: "a.ts" } }] },
        })}\n`, "utf8");
        const t = new Date(nowMs - 120_000);
        utimesSync(filePath, t, t);
      });
      const roots: ToolUseSessionRoot[] = [{ harness: "claude", root: claudeRoot }];
      const projectsFor = (project: string) => queryToolUseIndex({ since: "30d", includeCalls: true, project, indexPath }, { roots, nowMs })
        .calls.map((call) => call.projectRoot).sort();

      // LIKE folded case (Scout matched scout) and treated _ as a wildcard.
      expect(projectsFor("scout")).toEqual(["/w/openscout/scout"]);
      expect(projectsFor("Scout")).toEqual(["/w/Sources/Scout"]);
      expect(projectsFor("openscout/scout")).toEqual(["/w/openscout/scout"]);
      expect(projectsFor("/w/openscout/scout-apps")).toEqual(["/w/openscout/scout-apps"]);
      expect(projectsFor("my_scout")).toEqual(["/w/my_scout"]);
      expect(projectsFor("myxscout")).toEqual([]);
      expect(projectsFor("cout")).toEqual([]);

      const index = new SQLiteToolUseIndex({ indexPath });
      try {
        const plans = new Map(index.explainHotQueryPlans({
          sinceMs: nowMs - 30 * 86_400_000, untilMs: nowMs, toolName: "Read", harness: "claude",
          mcpServer: "scout", commandBin: "git", sessionId: "sess-1", project: "scout",
        }).map((plan) => [plan.name, plan.details.join(" | ")]));
        expect(plans.get("resolve_project_suffix")).toContain("SEARCH tool_call_project_suffixes USING PRIMARY KEY (suffix=?)");
        expect(plans.get("filter_project_window_totals")).toContain(
          "SEARCH tool_calls USING COVERING INDEX idx_tool_calls_project_root_ts (project_root=? AND ts>? AND ts<?)",
        );
        expect(plans.get("filter_project_window_totals")).not.toMatch(/\bSCAN tool_calls\b/u);
      } finally {
        index.close();
      }
    });
  });

  test("an index written before the suffix table is backfilled once on open", () => {
    withTempWorkspace((dir) => {
      const indexPath = join(dir, "tool-use-index.sqlite");
      new SQLiteToolUseIndex({ indexPath }).close();
      const legacy = new Database(indexPath);
      legacy.exec("DROP TABLE tool_call_project_suffixes");
      legacy.query(`INSERT INTO tool_calls (id, session_id, harness, project_root, ts, tool_name, tool_category, status,
        raw_ref_path, raw_ref_line, raw_ref_offset, raw_ref_bytes) VALUES ('c1', 's1', 'claude', '/w/openscout/scout', 1, 'Read', 'file_read', 'ok', '/x.jsonl', 1, 0, 1)`).run();
      legacy.close();

      new SQLiteToolUseIndex({ indexPath }).close();
      const reopened = new Database(indexPath, { readonly: true });
      try {
        expect((reopened.query(TOOL_USE_PROJECT_SQL.resolve).all("openscout/scout") as Array<{ project_root: string }>)
          .map((row) => row.project_root)).toEqual(["/w/openscout/scout"]);
      } finally {
        reopened.close();
      }
    });
  });

  test("projectRootSuffixes names the root and every tail after a slash", () => {
    expect(projectRootSuffixes("/a/b/c")).toEqual(["/a/b/c", "a/b/c", "b/c", "c"]);
    expect(projectRootSuffixes("/a/b/")).toEqual(["/a/b/", "a/b/", "b/"]);
    expect(projectRootSuffixes("plain")).toEqual(["plain"]);
  });
});
