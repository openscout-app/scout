import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolUseQueryResultSchema, ToolUseSummaryResultSchema } from "@openscout/runtime";

import { createScoutCommandContext } from "../context.ts";
import { createToolUseQueryOperations, describeScoutQueryApi, runScoutQuery } from "../../mcp/code-mode.ts";
import { parseQueryToolsArgs, runQueryCommand } from "./query.ts";

function makeCaptureContext(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  outputMode: "plain" | "json";
}) {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const context = createScoutCommandContext({
    cwd: options.cwd,
    env: options.env,
    outputMode: options.outputMode,
    stdout: (line) => stdoutLines.push(line),
    stderr: (line) => stderrLines.push(line),
  });
  return {
    context,
    stdout: () => stdoutLines.join("\n"),
    stderr: () => stderrLines.join("\n"),
  };
}

function withSyntheticSessions(run: (ctx: {
  dir: string;
  indexPath: string;
  env: NodeJS.ProcessEnv;
}) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "scout-cli-query-tools-"));
  const claudeRoot = join(dir, "claude");
  const codexRoot = join(dir, "codex");
  const indexPath = join(dir, "tool-use-index.sqlite");
  mkdirSync(join(claudeRoot, "repo"), { recursive: true });
  mkdirSync(join(codexRoot, "2026"), { recursive: true });

  const nowMs = Date.now();
  const recentIso = new Date(nowMs - 3_600_000).toISOString();

  const claudeFile = join(claudeRoot, "repo", "claude-cli-test.jsonl");
  writeFileSync(
    claudeFile,
    [
      JSON.stringify({
        type: "assistant",
        timestamp: recentIso,
        sessionId: "claude-cli-test",
        cwd: "/workspace/demo",
        message: {
          model: "claude-opus-4-5",
          content: [
            { type: "tool_use", id: "c1", name: "mcp__scout__ask", input: { to: "codex", message: "check" } },
            { type: "tool_use", id: "c2", name: "Bash", input: { command: "scout who" } },
          ],
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const codexFile = join(codexRoot, "2026", "codex-cli-test.jsonl");
  writeFileSync(
    codexFile,
    [
      JSON.stringify({
        type: "session_meta",
        timestamp: recentIso,
        payload: { id: "codex-cli-test", cwd: "/workspace/demo" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: recentIso,
        payload: {
          type: "function_call",
          call_id: "x1",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "claude -p 'compare'" }),
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const recentDate = new Date(nowMs - 60_000);
  utimesSync(claudeFile, recentDate, recentDate);
  utimesSync(codexFile, recentDate, recentDate);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    OPENSCOUT_SUPPORT_DIRECTORY: join(dir, "state"),
    OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT: claudeRoot,
    OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT: codexRoot,
    OPENSCOUT_TAIL_ANTIGRAVITY_ROOT: join(dir, "empty-agy"),
    OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT: join(dir, "empty-kimi"),
    OPENSCOUT_TAIL_GROK_SESSIONS_ROOT: join(dir, "empty-grok"),
    OPENSCOUT_TAIL_PI_SESSIONS_ROOT: join(dir, "empty-pi"),
    OPENSCOUT_TAIL_OPENCODE_DATA_DIR: join(dir, "empty-opencode"),
  };

  return Promise.resolve(run({ dir, indexPath, env })).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

describe("scout query tools CLI", () => {
  test("parses flags and rejects invalid options cleanly", () => {
    const parsed = parseQueryToolsArgs([
      "--since", "7d",
      "--harness", "claude,codex",
      "--group-by=command_bin",
      "--limit", "25",
      "--samples", "3",
      "--calls",
      "--revealed-preference",
      "--reindex",
    ]);
    expect(parsed.help).toBe(false);
    expect(parsed.revealedPreferenceFocus).toBe(true);
    expect(parsed.input).toEqual({
      since: "7d",
      harness: ["claude", "codex"],
      groupBy: "command_bin",
      limit: 25,
      samples: 3,
      includeCalls: true,
      reindex: true,
    });

    expect(() => parseQueryToolsArgs(["--group-by", "bogus"])).toThrow(/invalid --group-by/);
    expect(() => parseQueryToolsArgs(["--limit", "0"])).toThrow(/invalid --limit/);
    expect(() => parseQueryToolsArgs(["--unknown-flag"])).toThrow(/unknown flag/);
  });

  test("renders help for --help and subcommand --help", async () => {
    const cap = makeCaptureContext({ cwd: "/tmp", env: process.env, outputMode: "plain" });
    await runQueryCommand(cap.context, ["--help"]);
    expect(cap.stdout()).toContain("Usage:");
    expect(cap.stdout()).toContain("scout query tools");

    const cap2 = makeCaptureContext({ cwd: "/tmp", env: process.env, outputMode: "plain" });
    await runQueryCommand(cap2.context, ["tools", "--help"]);
    expect(cap2.stdout()).toContain("scout query tools");
  });

  test("executes scout query tools --since 30d --json with Zod-validated output and revealed preference", async () => {
    await withSyntheticSessions(async ({ dir, indexPath, env }) => {
      const cap = makeCaptureContext({ cwd: dir, env, outputMode: "json" });
      await runQueryCommand(cap.context, [
        "tools",
        "--since", "30d",
        "--calls",
        "--index-path", indexPath,
      ]);

      const parsed = ToolUseQueryResultSchema.parse(JSON.parse(cap.stdout()));
      expect(parsed.totals.calls).toBe(3);
      expect(parsed.totals.distinctSessions).toBe(2);
      expect(parsed.revealedPreference.scoutMcpCalls).toBe(1);
      expect(parsed.revealedPreference.scoutCliCalls).toBe(1);
      expect(parsed.revealedPreference.scoutTotalCalls).toBe(2);
      expect(parsed.revealedPreference.rawHarnessCliCalls).toBe(1);
      expect(parsed.calls).toHaveLength(3);

      // Plain mode renders breakdown + revealed preference cleanly on warm index.
      const plainCap = makeCaptureContext({ cwd: dir, env, outputMode: "plain" });
      await runQueryCommand(plainCap.context, [
        "tools",
        "--since", "30d",
        "--revealed-preference",
        "--index-path", indexPath,
      ]);
      const text = plainCap.stdout();
      expect(text).toContain("Tool-use index");
      expect(text).toContain("skipped=2 indexed=0");
      expect(text).toContain("Revealed preference (Scout vs raw harness CLI):");
      expect(text).toContain("Scout MCP:");
      expect(text).toContain("Raw harness CLI:");
    });
  });

  test("exposes read-only scout.tools.query and scout.tools.summary in scout_query code-mode", async () => {
    await withSyntheticSessions(async ({ indexPath, env }) => {
      const operations = createToolUseQueryOperations({ env, indexPath });
      const dts = describeScoutQueryApi("tools", operations);
      expect(dts).toContain("interface ScoutQueryToolsApi");
      expect(dts).toContain("query(");
      expect(dts).toContain("summary(");

      const queryRun = await runScoutQuery({
        operations,
        code: `
          const [q, s] = await Promise.all([
            scout.tools.query({ since: "30d", groupBy: "command_bin", includeCalls: true }),
            scout.tools.summary({ since: "30d" }),
          ]);
          return { q, s };
        `,
      });
      expect(queryRun.ok).toBe(true);
      const val = queryRun.value as { q: unknown; s: unknown };
      const parsedQuery = ToolUseQueryResultSchema.parse(val.q);
      const parsedSummary = ToolUseSummaryResultSchema.parse(val.s);
      expect(parsedQuery.totals.calls).toBe(3);
      expect(parsedSummary.totals.calls).toBe(3);
      expect(parsedSummary.revealedPreference.scoutTotalCalls).toBe(2);
      expect(parsedSummary.revealedPreference.rawHarnessCliCalls).toBe(1);

      // Strict input schema rejects arbitrary indexPath from sandboxed code.
      const rejected = await runScoutQuery({
        operations,
        code: `return await scout.tools.query({ indexPath: "/etc/passwd" });`,
      });
      expect(rejected.ok).toBe(false);
      expect(rejected.field).toBe("indexPath");
    });
  });
});
