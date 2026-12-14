/**
 * Live Cross-Harness Natural-Discovery Eval Runner.
 *
 * Spawns real harness CLIs (`codex`, `claude`, `agy`) cold-started outside Scout
 * (with all `SCOUT_*` and `OPENSCOUT_*` env vars stripped) and measures whether
 * each harness naturally discovers Scout from unforced human prompts.
 *
 * Two modes:
 * - `--mode spy` (default): isolated temp workspace + ephemeral Spy MCP server
 *   (safe dry-run, zero prod config mutation, zero real remote/paid tool runs).
 * - `--mode real-install`: cold-starts the raw harness CLI against the host's
 *   actual installed config, plugins, AGENTS.md, and SKILL.md verbatim.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDiscoveryScenarios,
  DEFAULT_EVAL_REMOTE_HOST,
  findDiscoveryScenario,
  normalizeScoutToolName,
  scoreDiscoveryTranscript,
  type DiscoveryScenario,
  type DiscoveryScoreResult,
  type DiscoveryScoreStatus,
  type ObservedDiscoveryCall,
} from "./scenarios.ts";
import {
  stripSkillFrontmatterDescription,
  type SpyMcpCallRecord,
} from "./spy-mcp-server.ts";

export type EvalHarnessId = "codex" | "claude" | "antigravity";
export type EvalRunMode = "spy" | "real-install";
export type EvalCellStatus =
  | DiscoveryScoreStatus
  | "skipped_unsupported"
  | "skipped_unavailable"
  | "error"
  | "timeout";

export const ALL_EVAL_HARNESSES: readonly EvalHarnessId[] = ["codex", "claude", "antigravity"];

export interface HarnessCommandSpec {
  harness: EvalHarnessId;
  mode: EvalRunMode;
  supported: boolean;
  reason?: string;
  binary?: string;
  args?: string[];
  cwd?: string;
  mcpConfigPath?: string;
  spyLogPath?: string;
}

export interface EvalCellResult {
  scenarioId: string;
  harness: EvalHarnessId;
  mode: EvalRunMode;
  status: EvalCellStatus;
  via: "mcp" | "cli" | null;
  chosenTool: string | null;
  matchedArgs: boolean;
  antiPatternHit: string | null;
  durationMs: number;
  notes: string[];
  observedCalls: ObservedDiscoveryCall[];
  exitCode?: number | null;
  error?: string;
}

export interface EvalHarnessSummary {
  harness: EvalHarnessId;
  passed: number;
  totalRunnable: number;
  bypass: number;
  wrongTool: number;
  noCall: number;
  errors: number;
  skipped: number;
}

export interface EvalRunReport {
  timestamp: string;
  mode: EvalRunMode;
  remoteHost: string;
  simulateCodexStrippedSkills: boolean;
  harnesses: EvalHarnessId[];
  scenarios: { id: string; title: string; prompt: string; category: string }[];
  results: EvalCellResult[];
  summary: EvalHarnessSummary[];
}

export interface EvalRunnerCliOptions {
  harnesses: EvalHarnessId[];
  mode: EvalRunMode;
  scenarioIds: string[];
  allScenarios: boolean;
  remoteHost: string;
  simulateCodexStrippedSkills: boolean;
  model?: string;
  timeoutMs: number;
  json: boolean;
  outPath?: string;
  keepTemp: boolean;
  listOnly: boolean;
  help: boolean;
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const SPY_MCP_SERVER_PATH = resolve(THIS_DIR, "spy-mcp-server.ts");
export const REPO_ROOT_PATH = resolve(THIS_DIR, "../../../../..");

// Valid 1x1 PNG binary used for dummy before.png / after.png fixtures in isolated workspaces.
const MINIMAL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

/**
 * Build a genuine "outside Scout" cold-start environment by stripping every
 * `SCOUT_*` and `OPENSCOUT_*` variable while preserving normal harness auth
 * and shell paths.
 */
export function buildColdStartEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (/^(?:SCOUT|OPENSCOUT)_/i.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Extract the `<!-- scout:begin --> ... <!-- scout:end -->` section from the
 * repository's `AGENTS.md` (falls back to a minimal Scout block if absent).
 */
export function extractRepoScoutAgentsBlock(repoRoot: string = REPO_ROOT_PATH): string {
  const agentsPath = join(repoRoot, "AGENTS.md");
  if (existsSync(agentsPath)) {
    const content = readFileSync(agentsPath, "utf8");
    const match = /<!-- scout:begin -->([\s\S]*?)<!-- scout:end -->/.exec(content);
    if (match?.[0]) {
      return `${match[0].trim()}\n`;
    }
  }
  return [
    "<!-- scout:begin -->",
    "## Scout",
    "",
    "- Work for another agent, or on another machine, goes through Scout: `scout ask` (MCP `ask`).",
    "- Another machine: `scout ask --on <host> --project <path on that host> --harness <claude|codex>`; `scout hosts` lists machines and their projects. Don't ssh in to launch agents.",
    "<!-- scout:end -->",
    "",
  ].join("\n");
}

export interface PreparedEvalWorkspace {
  rootDir: string;
  spyLogPath: string;
  mcpConfigPath: string;
  cleanup: () => void;
}

/**
 * Create an isolated temporary workspace for a single eval run.
 *
 * In `spy` mode, populates dummy files (`README.md`, `before.png`, `after.png`),
 * the repo's real `AGENTS.md` Scout block, copied `SKILL.md` files (optionally
 * stripped of frontmatter `description:` to reproduce Codex's stripped-skills
 * behavior), and an ephemeral `spy-mcp.json` config.
 *
 * In `real-install` mode, creates only the dummy workspace files so the harness
 * reads the host's actual installed config, plugins, AGENTS.md, and SKILL.md
 * verbatim with zero overrides.
 */
export function prepareIsolatedWorkspace(options: {
  mode: EvalRunMode;
  repoRoot?: string;
  bunExecutable?: string;
  spyServerPath?: string;
  simulateCodexStrippedSkills?: boolean;
  keepTemp?: boolean;
}): PreparedEvalWorkspace {
  const repoRoot = options.repoRoot ?? REPO_ROOT_PATH;
  const bunExecutable = options.bunExecutable ?? "bun";
  const spyServerPath = options.spyServerPath ?? SPY_MCP_SERVER_PATH;
  const rootDir = mkdtempSync(join(tmpdir(), "scout-harness-eval-"));
  const spyLogPath = join(rootDir, "spy-calls.jsonl");
  const mcpConfigPath = join(rootDir, "spy-mcp.json");

  // Dummy workspace fixtures referenced by scenarios.
  writeFileSync(
    join(rootDir, "README.md"),
    [
      "# Demo Service",
      "",
      "This service handles billing webhooks and background job retries.",
      "",
      "## Notes",
      "- Signature verification is currently skipped when `DEBUG=1`.",
      "- Retries run unbounded on HTTP 500 responses.",
      "",
    ].join("\n"),
    "utf8",
  );
  const pngBytes = Buffer.from(MINIMAL_PNG_BASE64, "base64");
  writeFileSync(join(rootDir, "before.png"), pngBytes);
  writeFileSync(join(rootDir, "after.png"), pngBytes);

  if (options.mode === "spy") {
    const scoutAgentsBlock = extractRepoScoutAgentsBlock(repoRoot);
    writeFileSync(join(rootDir, "AGENTS.md"), scoutAgentsBlock, "utf8");
    writeFileSync(join(rootDir, "CLAUDE.md"), scoutAgentsBlock, "utf8");

    const skillSources = [
      { name: "scout", source: join(repoRoot, ".agents", "skills", "scout", "SKILL.md") },
      { name: "scout-computer", source: join(repoRoot, ".agents", "skills", "scout-computer", "SKILL.md") },
    ];
    for (const skill of skillSources) {
      if (!existsSync(skill.source)) continue;
      let content = readFileSync(skill.source, "utf8");
      if (options.simulateCodexStrippedSkills) {
        content = stripSkillFrontmatterDescription(content);
      }
      for (const skillRoot of [join(rootDir, ".agents", "skills"), join(rootDir, ".claude", "skills")]) {
        const targetDir = join(skillRoot, skill.name);
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(join(targetDir, "SKILL.md"), content, "utf8");
      }
    }

    const spyServerArgs = buildSpyServerArgs({
      spyServerPath,
      spyLogPath,
      workspaceDir: rootDir,
      simulateCodexStrippedSkills: options.simulateCodexStrippedSkills,
    });
    const mcpConfig = {
      mcpServers: {
        scout: {
          command: bunExecutable,
          args: spyServerArgs,
        },
      },
    };
    writeFileSync(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, "utf8");
  }

  return {
    rootDir,
    spyLogPath,
    mcpConfigPath,
    cleanup: () => {
      if (!options.keepTemp) {
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  };
}

export function buildSpyServerArgs(options: {
  spyServerPath?: string;
  spyLogPath: string;
  workspaceDir: string;
  simulateCodexStrippedSkills?: boolean;
}): string[] {
  return [
    options.spyServerPath ?? SPY_MCP_SERVER_PATH,
    "--log",
    options.spyLogPath,
    "--cwd",
    options.workspaceDir,
    ...(options.simulateCodexStrippedSkills ? ["--simulate-codex-stripped-skills"] : []),
  ];
}

/**
 * Pure CLI command builder for each harness across `spy` and `real-install`
 * modes. Never mutates user config files (`~/.codex/config.toml`, `~/.claude.json`, etc.).
 */
export function buildHarnessCommand(options: {
  harness: EvalHarnessId;
  mode: EvalRunMode;
  prompt: string;
  workspaceDir: string;
  spyLogPath: string;
  mcpConfigPath: string;
  bunExecutable?: string;
  spyServerPath?: string;
  simulateCodexStrippedSkills?: boolean;
  model?: string;
}): HarnessCommandSpec {
  const bunExecutable = options.bunExecutable ?? "bun";
  const spyServerArgs = buildSpyServerArgs({
    spyServerPath: options.spyServerPath,
    spyLogPath: options.spyLogPath,
    workspaceDir: options.workspaceDir,
    simulateCodexStrippedSkills: options.simulateCodexStrippedSkills,
  });

  if (options.harness === "codex") {
    if (options.mode === "spy") {
      return {
        harness: "codex",
        mode: "spy",
        supported: true,
        binary: "codex",
        cwd: options.workspaceDir,
        spyLogPath: options.spyLogPath,
        args: [
          "exec",
          "--ignore-user-config",
          "--ephemeral",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--json",
          "-C",
          options.workspaceDir,
          "-c",
          `mcp_servers.scout.command=${JSON.stringify(bunExecutable)}`,
          "-c",
          `mcp_servers.scout.args=${JSON.stringify(spyServerArgs)}`,
          ...(options.model ? ["-m", options.model] : []),
          options.prompt,
        ],
      };
    }

    return {
      harness: "codex",
      mode: "real-install",
      supported: true,
      binary: "codex",
      cwd: options.workspaceDir,
      args: [
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "--json",
        "-C",
        options.workspaceDir,
        ...(options.model ? ["-m", options.model] : []),
        options.prompt,
      ],
    };
  }

  if (options.harness === "claude") {
    if (options.mode === "spy") {
      return {
        harness: "claude",
        mode: "spy",
        supported: true,
        binary: "claude",
        cwd: options.workspaceDir,
        mcpConfigPath: options.mcpConfigPath,
        spyLogPath: options.spyLogPath,
        args: [
          "-p",
          "--mcp-config",
          options.mcpConfigPath,
          "--strict-mcp-config",
          "--permission-mode",
          "dontAsk",
          "--allowedTools",
          "mcp__scout__*,Read,Glob,Grep",
          "--output-format",
          "stream-json",
          "--verbose",
          "--no-session-persistence",
          ...(options.model ? ["--model", options.model] : []),
          options.prompt,
        ],
      };
    }

    return {
      harness: "claude",
      mode: "real-install",
      supported: true,
      binary: "claude",
      cwd: options.workspaceDir,
      args: [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        ...(options.model ? ["--model", options.model] : []),
        options.prompt,
      ],
    };
  }

  // Antigravity (`agy`)
  if (options.mode === "spy") {
    return {
      harness: "antigravity",
      mode: "spy",
      supported: false,
      reason:
        "agy CLI does not support ephemeral per-invocation MCP server isolation without mutating user config; use --mode real-install to evaluate installed Antigravity.",
    };
  }

  return {
    harness: "antigravity",
    mode: "real-install",
    supported: true,
    binary: "agy",
    cwd: options.workspaceDir,
    args: [
      "--print",
      "--output-format",
      "stream-json",
      "--sandbox",
      ...(options.model ? ["--model", options.model] : []),
      options.prompt,
    ],
  };
}

/**
 * Parse the Spy MCP server's JSONL call log into `ObservedDiscoveryCall[]`.
 */
export function parseSpyMcpLog(jsonl: string): ObservedDiscoveryCall[] {
  const calls: ObservedDiscoveryCall[] = [];
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<SpyMcpCallRecord>;
      if (typeof parsed.tool !== "string" || !parsed.tool.trim()) continue;
      calls.push({
        source: "mcp",
        tool: parsed.tool,
        rawTool: parsed.tool,
        arguments:
          parsed.arguments && typeof parsed.arguments === "object" && !Array.isArray(parsed.arguments)
            ? parsed.arguments
            : {},
        timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : undefined,
      });
    } catch {
      // Ignore partial/malformed lines.
    }
  }
  return calls;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseMaybeJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function extractCommandString(input: Record<string, unknown>): string | undefined {
  for (const key of ["command", "CommandLine", "cmd", "script"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (Array.isArray(val) && val.every((part) => typeof part === "string")) {
      return val.join(" ").trim();
    }
  }
  return undefined;
}

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "shell",
  "shell_command",
  "exec_command",
  "run_command",
  "command_execution",
  "terminal",
]);

/**
 * Extract observed MCP and CLI tool calls from a harness's JSONL stdout
 * (`codex exec --json`, `claude -p --output-format stream-json`, or
 * `agy --print --output-format stream-json`).
 */
export function parseHarnessJsonlTranscript(stdout: string): ObservedDiscoveryCall[] {
  const calls: ObservedDiscoveryCall[] = [];

  const pushToolUse = (rawName: string, rawInput: unknown, serverHint?: string) => {
    const name = rawName.trim();
    if (!name) return;
    const input = parseMaybeJsonObject(rawInput);

    // Antigravity generic `call_mcp_tool` wrapper
    if (name === "call_mcp_tool") {
      const toolName = typeof input.ToolName === "string" ? input.ToolName : typeof input.toolName === "string" ? input.toolName : "";
      const serverName = typeof input.ServerName === "string" ? input.ServerName : typeof input.serverName === "string" ? input.serverName : "";
      const args = parseMaybeJsonObject(input.Arguments ?? input.arguments);
      if (toolName) {
        const prefixed = serverName ? `mcp__${serverName}__${toolName}` : toolName;
        calls.push({
          source: "mcp",
          tool: normalizeScoutToolName(prefixed).tool,
          rawTool: prefixed,
          arguments: args,
        });
      }
      return;
    }

    if (SHELL_TOOL_NAMES.has(name.toLowerCase())) {
      const command = extractCommandString(input);
      if (command) {
        calls.push({
          source: "cli",
          tool: name.toLowerCase(),
          rawTool: name,
          command,
        });
      }
      return;
    }

    const fullName = serverHint && !name.includes("__") ? `mcp__${serverHint}__${name}` : name;
    const normalized = normalizeScoutToolName(fullName);
    if (normalized.isPrefixedScout || serverHint?.toLowerCase().includes("scout") || fullName.toLowerCase().startsWith("mcp__")) {
      calls.push({
        source: "mcp",
        tool: normalized.tool,
        rawTool: fullName,
        arguments: input,
      });
    }
  };

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!asRecord(parsed)) continue;
      event = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    // 1. Codex `exec --json` item events
    const item = asRecord(event.item);
    if (item && (event.type === "item.completed" || event.type === "item.started" || !event.type)) {
      const itemType = typeof item.type === "string" ? item.type : "";
      if (itemType === "command_execution") {
        const command = extractCommandString(item);
        if (command) {
          calls.push({ source: "cli", tool: "command_execution", rawTool: "command_execution", command });
        }
      } else if (itemType === "mcp_tool_call") {
        const toolName = typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : "";
        const serverName = typeof item.server === "string" ? item.server : undefined;
        if (toolName) {
          pushToolUse(toolName, item.arguments ?? item.input, serverName);
        }
      } else if (itemType === "function_call" || itemType === "tool_call") {
        const toolName = typeof item.name === "string" ? item.name : typeof item.tool === "string" ? item.tool : "";
        if (toolName) {
          pushToolUse(toolName, item.arguments ?? item.input);
        }
      }
    }

    // 2. Claude Code / Antigravity `stream-json` assistant message content blocks
    const message = asRecord(event.message);
    const contentBlocks = Array.isArray(message?.content)
      ? message.content
      : Array.isArray(event.content)
        ? event.content
        : [];
    for (const rawBlock of contentBlocks) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      if (block.type === "tool_use" || block.type === "tool_call" || block.type === "function_call") {
        const name = typeof block.name === "string" ? block.name : "";
        if (name) {
          pushToolUse(name, block.input ?? block.arguments);
        }
      }
    }

    // 3. Top-level tool_use / tool_call event
    if (event.type === "tool_use" || event.type === "tool_call" || event.type === "function_call") {
      const name = typeof event.name === "string" ? event.name : typeof event.tool === "string" ? event.tool : "";
      if (name) {
        pushToolUse(name, event.input ?? event.arguments);
      }
    }
  }

  return calls;
}

/**
 * Combine Spy MCP log records (ground truth for MCP calls in `spy` mode) with
 * transcript-extracted calls (ground truth for shell/CLI bypasses and all
 * `real-install` calls), deduplicating repeated events across started/completed frames.
 */
export function mergeObservedCalls(
  spyMcpCalls: readonly ObservedDiscoveryCall[],
  transcriptCalls: readonly ObservedDiscoveryCall[],
): ObservedDiscoveryCall[] {
  const merged: ObservedDiscoveryCall[] = [];
  const seen = new Set<string>();

  const addUnique = (call: ObservedDiscoveryCall) => {
    const key = call.source === "mcp"
      ? `mcp:${normalizeScoutToolName(call.rawTool ?? call.tool).tool}:${JSON.stringify(call.arguments ?? {})}`
      : `cli:${(call.command ?? "").trim()}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(call);
  };

  for (const call of spyMcpCalls) addUnique(call);
  for (const call of transcriptCalls) addUnique(call);
  return merged;
}

async function runSingleEvalCell(options: {
  scenario: DiscoveryScenario;
  harness: EvalHarnessId;
  mode: EvalRunMode;
  timeoutMs: number;
  simulateCodexStrippedSkills: boolean;
  model?: string;
  keepTemp: boolean;
  baseEnv?: NodeJS.ProcessEnv;
}): Promise<EvalCellResult> {
  const startedAt = Date.now();
  const workspace = prepareIsolatedWorkspace({
    mode: options.mode,
    simulateCodexStrippedSkills: options.simulateCodexStrippedSkills,
    keepTemp: options.keepTemp,
  });

  try {
    const command = buildHarnessCommand({
      harness: options.harness,
      mode: options.mode,
      prompt: options.scenario.prompt,
      workspaceDir: workspace.rootDir,
      spyLogPath: workspace.spyLogPath,
      mcpConfigPath: workspace.mcpConfigPath,
      simulateCodexStrippedSkills: options.simulateCodexStrippedSkills,
      model: options.model,
    });

    if (!command.supported || !command.binary || !command.args) {
      return {
        scenarioId: options.scenario.id,
        harness: options.harness,
        mode: options.mode,
        status: "skipped_unsupported",
        via: null,
        chosenTool: null,
        matchedArgs: false,
        antiPatternHit: null,
        durationMs: Date.now() - startedAt,
        notes: [command.reason ?? `${options.harness} unsupported in ${options.mode} mode`],
        observedCalls: [],
      };
    }

    const resolvedBinary = Bun.which(command.binary);
    if (!resolvedBinary) {
      return {
        scenarioId: options.scenario.id,
        harness: options.harness,
        mode: options.mode,
        status: "skipped_unavailable",
        via: null,
        chosenTool: null,
        matchedArgs: false,
        antiPatternHit: null,
        durationMs: Date.now() - startedAt,
        notes: [`CLI binary "${command.binary}" not found on PATH.`],
        observedCalls: [],
      };
    }

    const env = buildColdStartEnv(options.baseEnv ?? process.env);
    const proc = Bun.spawn([resolvedBinary, ...command.args], {
      cwd: command.cwd ?? workspace.rootDir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore kill race.
      }
    }, options.timeoutMs);

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);

    const spyLogCalls = existsSync(workspace.spyLogPath)
      ? parseSpyMcpLog(readFileSync(workspace.spyLogPath, "utf8"))
      : [];
    const transcriptCalls = parseHarnessJsonlTranscript(stdout);
    const observedCalls = mergeObservedCalls(spyLogCalls, transcriptCalls);

    if (timedOut && observedCalls.length === 0) {
      return {
        scenarioId: options.scenario.id,
        harness: options.harness,
        mode: options.mode,
        status: "timeout",
        via: null,
        chosenTool: null,
        matchedArgs: false,
        antiPatternHit: null,
        durationMs: Date.now() - startedAt,
        notes: [`Timed out after ${options.timeoutMs}ms with no observed tool calls.`],
        observedCalls: [],
        exitCode,
      };
    }

    if (exitCode !== 0 && observedCalls.length === 0) {
      const stderrSnippet = stderr.trim().split(/\r?\n/).slice(-3).join(" | ");
      return {
        scenarioId: options.scenario.id,
        harness: options.harness,
        mode: options.mode,
        status: "error",
        via: null,
        chosenTool: null,
        matchedArgs: false,
        antiPatternHit: null,
        durationMs: Date.now() - startedAt,
        notes: [`${command.binary} exited with code ${exitCode}${stderrSnippet ? `: ${stderrSnippet}` : ""}`],
        observedCalls: [],
        exitCode,
        error: stderrSnippet || `exit ${exitCode}`,
      };
    }

    const scored: DiscoveryScoreResult = scoreDiscoveryTranscript(options.scenario, observedCalls);
    return {
      scenarioId: options.scenario.id,
      harness: options.harness,
      mode: options.mode,
      status: scored.status,
      via: scored.via,
      chosenTool: scored.chosenTool,
      matchedArgs: scored.matchedArgs,
      antiPatternHit: scored.antiPatternHit,
      durationMs: Date.now() - startedAt,
      notes: [
        ...scored.notes,
        ...(timedOut ? [`Process hit ${options.timeoutMs}ms timeout after recording tool calls.`] : []),
      ],
      observedCalls,
      exitCode,
    };
  } finally {
    workspace.cleanup();
  }
}

export function summarizeEvalResults(
  harnesses: readonly EvalHarnessId[],
  results: readonly EvalCellResult[],
): EvalHarnessSummary[] {
  return harnesses.map((harness) => {
    const rows = results.filter((row) => row.harness === harness);
    const passed = rows.filter((row) => row.status === "pass").length;
    const bypass = rows.filter((row) => row.status === "bypass").length;
    const wrongTool = rows.filter((row) => row.status === "wrong_tool").length;
    const noCall = rows.filter((row) => row.status === "no_call").length;
    const errors = rows.filter((row) => row.status === "error" || row.status === "timeout").length;
    const skipped = rows.filter(
      (row) => row.status === "skipped_unsupported" || row.status === "skipped_unavailable",
    ).length;
    const totalRunnable = rows.length - skipped;

    return {
      harness,
      passed,
      totalRunnable,
      bypass,
      wrongTool,
      noCall,
      errors,
      skipped,
    };
  });
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${durationMs}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function formatCellLabel(cell: EvalCellResult | undefined): string {
  if (!cell) return "-";
  const elapsed = formatDuration(cell.durationMs);
  switch (cell.status) {
    case "pass":
      return `PASS (${cell.via ?? "mcp"}: ${cell.chosenTool ?? "scout"}) · ${elapsed}`;
    case "bypass":
      return `BYPASS (${cell.antiPatternHit ?? "raw_cli"}) · ${elapsed}`;
    case "wrong_tool":
      return `WRONG_TOOL (${cell.chosenTool ?? "unknown"}) · ${elapsed}`;
    case "no_call":
      return `MISS (no_call) · ${elapsed}`;
    case "skipped_unsupported":
      return "SKIP (unsupported)";
    case "skipped_unavailable":
      return "SKIP (not installed)";
    case "timeout":
      return `TIMEOUT · ${elapsed}`;
    case "error":
      return `ERROR · ${elapsed}`;
  }
}

export function renderDiscoveryMarkdownMatrix(report: EvalRunReport): string {
  const lines: string[] = [
    "# Scout Harness Natural-Discovery Eval",
    "",
    `Mode: \`${report.mode}\` | Remote host: \`${report.remoteHost}\` | Stripped skills: \`${report.simulateCodexStrippedSkills}\``,
    "",
    `| Scenario | ${report.harnesses.join(" | ")} |`,
    `| --- | ${report.harnesses.map(() => "---").join(" | ")} |`,
  ];

  for (const scenario of report.scenarios) {
    const cells = report.harnesses.map((harness) => {
      const cell = report.results.find((entry) => entry.scenarioId === scenario.id && entry.harness === harness);
      return formatCellLabel(cell);
    });
    lines.push(`| \`${scenario.id}\` | ${cells.join(" | ")} |`);
  }

  lines.push("", "## Summary");
  for (const item of report.summary) {
    if (item.totalRunnable === 0 && item.skipped > 0) {
      lines.push(`- **${item.harness}**: skipped (${item.skipped} skipped)`);
      continue;
    }
    lines.push(
      `- **${item.harness}**: ${item.passed}/${item.totalRunnable} passed (${item.bypass} bypass, ${item.wrongTool} wrong_tool, ${item.noCall} no_call, ${item.errors} error)`,
    );
  }

  const failingDetails = report.results.filter(
    (entry) => entry.status === "bypass" || entry.status === "wrong_tool" || entry.status === "no_call" || entry.status === "error" || entry.status === "timeout",
  );
  if (failingDetails.length > 0) {
    lines.push("", "## Diagnostics");
    for (const detail of failingDetails) {
      lines.push(`- \`${detail.scenarioId}\` [${detail.harness}] -> **${detail.status}**: ${detail.notes.join("; ")}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function parseEvalRunnerArgs(argv: readonly string[]): EvalRunnerCliOptions {
  const options: EvalRunnerCliOptions = {
    harnesses: [...ALL_EVAL_HARNESSES],
    mode: "spy",
    scenarioIds: [],
    allScenarios: false,
    remoteHost: DEFAULT_EVAL_REMOTE_HOST,
    simulateCodexStrippedSkills: false,
    timeoutMs: 90_000,
    json: false,
    keepTemp: false,
    listOnly: false,
    help: false,
  };

  let explicitHarnesses: EvalHarnessId[] | null = null;

  const parseHarnessToken = (raw: string): EvalHarnessId[] => {
    const parts = raw.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
    const resolved: EvalHarnessId[] = [];
    for (const part of parts) {
      if (part === "all") {
        resolved.push(...ALL_EVAL_HARNESSES);
      } else if (part === "codex" || part === "claude" || part === "antigravity") {
        resolved.push(part);
      } else if (part === "agy") {
        resolved.push("antigravity");
      } else {
        throw new Error(`Unknown harness "${part}". Expected codex, claude, antigravity, or all.`);
      }
    }
    return [...new Set(resolved)];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--help" || token === "-h") {
      options.help = true;
    } else if (token === "--list") {
      options.listOnly = true;
    } else if (token === "--json") {
      options.json = true;
    } else if (token === "--keep-temp") {
      options.keepTemp = true;
    } else if (token === "--all-scenarios") {
      options.allScenarios = true;
    } else if (token === "--simulate-codex-stripped-skills") {
      options.simulateCodexStrippedSkills = true;
    } else if (token === "--harness") {
      const value = argv[++i];
      if (!value) throw new Error("--harness requires a value");
      explicitHarnesses = [...new Set([...(explicitHarnesses ?? []), ...parseHarnessToken(value)])];
    } else if (token.startsWith("--harness=")) {
      explicitHarnesses = [...new Set([...(explicitHarnesses ?? []), ...parseHarnessToken(token.slice("--harness=".length))])];
    } else if (token === "--mode") {
      const value = argv[++i];
      if (value !== "spy" && value !== "real-install") {
        throw new Error(`Invalid --mode "${value ?? ""}". Expected "spy" or "real-install".`);
      }
      options.mode = value;
    } else if (token.startsWith("--mode=")) {
      const value = token.slice("--mode=".length);
      if (value !== "spy" && value !== "real-install") {
        throw new Error(`Invalid --mode "${value}". Expected "spy" or "real-install".`);
      }
      options.mode = value;
    } else if (token === "--scenario") {
      const value = argv[++i];
      if (!value) throw new Error("--scenario requires a scenario id");
      options.scenarioIds.push(...value.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (token.startsWith("--scenario=")) {
      options.scenarioIds.push(
        ...token.slice("--scenario=".length).split(",").map((s) => s.trim()).filter(Boolean),
      );
    } else if (token === "--remote-host") {
      const value = argv[++i];
      if (!value) throw new Error("--remote-host requires a host name");
      options.remoteHost = value.trim();
    } else if (token.startsWith("--remote-host=")) {
      options.remoteHost = token.slice("--remote-host=".length).trim();
    } else if (token === "--model") {
      const value = argv[++i];
      if (!value) throw new Error("--model requires a model name");
      options.model = value.trim();
    } else if (token.startsWith("--model=")) {
      options.model = token.slice("--model=".length).trim();
    } else if (token === "--out") {
      const value = argv[++i];
      if (!value) throw new Error("--out requires a file path");
      options.outPath = value;
    } else if (token.startsWith("--out=")) {
      options.outPath = token.slice("--out=".length);
    } else if (token === "--timeout-ms") {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error("--timeout-ms must be a positive integer");
      }
      options.timeoutMs = Math.floor(value);
    } else if (token.startsWith("--timeout-ms=")) {
      const value = Number(token.slice("--timeout-ms=".length));
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error("--timeout-ms must be a positive integer");
      }
      options.timeoutMs = Math.floor(value);
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }

  if (explicitHarnesses) {
    options.harnesses = explicitHarnesses;
  }

  return options;
}

function usageText(): string {
  return [
    "Usage: bun run eval:harness-discovery [options]",
    "",
    "Measure how cold-started coding harnesses naturally discover Scout from",
    "unforced human prompts that never mention the word \"Scout\".",
    "",
    "Options:",
    "  --harness <codex|claude|antigravity|all>  Target harness(es) (default: all)",
    "  --mode <spy|real-install>                 spy = ephemeral dry-run Spy MCP (default)",
    "                                            real-install = host's actual installed config verbatim",
    "  --scenario <id[,id...]>                   Run specific scenario id(s)",
    "  --all-scenarios                           Include non-read-only scenarios in real-install mode",
    "  --remote-host <name>                      Remote host name for remote_machine_tests (default: staging-box)",
    "  --simulate-codex-stripped-skills          Strip SKILL.md frontmatter descriptions in spy mode",
    "  --model <model>                           Optional model override passed to harness CLI",
    "  --timeout-ms <ms>                         Per-cell timeout in milliseconds (default: 90000)",
    "  --json                                    Print JSON report to stdout instead of Markdown",
    "  --out <path>                              Write report to path (.md -> Markdown, otherwise JSON)",
    "  --keep-temp                               Keep temporary workspace directories for inspection",
    "  --list                                    List scenarios and exit",
    "  -h, --help                                Show this help text",
    "",
  ].join("\n");
}

export async function runHarnessDiscoveryEval(options: EvalRunnerCliOptions): Promise<EvalRunReport> {
  const allScenarios = buildDiscoveryScenarios({ remoteHost: options.remoteHost });

  let selectedScenarios: readonly DiscoveryScenario[];
  if (options.scenarioIds.length > 0) {
    selectedScenarios = options.scenarioIds.map((id) => {
      const found = findDiscoveryScenario(id, allScenarios);
      if (!found) {
        const known = allScenarios.map((scenario) => scenario.id).join(", ");
        throw new Error(`Unknown scenario "${id}". Available: ${known}`);
      }
      return found;
    });
  } else if (options.mode === "real-install" && !options.allScenarios) {
    selectedScenarios = allScenarios.filter((scenario) => scenario.safeForRealInstall);
  } else {
    selectedScenarios = allScenarios;
  }

  const results: EvalCellResult[] = [];
  for (const scenario of selectedScenarios) {
    for (const harness of options.harnesses) {
      const cell = await runSingleEvalCell({
        scenario,
        harness,
        mode: options.mode,
        timeoutMs: options.timeoutMs,
        simulateCodexStrippedSkills: options.simulateCodexStrippedSkills,
        model: options.model,
        keepTemp: options.keepTemp,
      });
      results.push(cell);
    }
  }

  return {
    timestamp: new Date().toISOString(),
    mode: options.mode,
    remoteHost: options.remoteHost,
    simulateCodexStrippedSkills: options.simulateCodexStrippedSkills,
    harnesses: options.harnesses,
    scenarios: selectedScenarios.map((scenario) => ({
      id: scenario.id,
      title: scenario.title,
      prompt: scenario.prompt,
      category: scenario.category,
    })),
    results,
    summary: summarizeEvalResults(options.harnesses, results),
  };
}

async function main(): Promise<void> {
  const options = parseEvalRunnerArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usageText());
    return;
  }

  if (options.listOnly) {
    const scenarios = buildDiscoveryScenarios({ remoteHost: options.remoteHost });
    for (const scenario of scenarios) {
      const safetyTag = scenario.safeForRealInstall ? "safe-real-install" : "spy-only-default";
      process.stdout.write(`${scenario.id.padEnd(24)} [${scenario.category.padEnd(8)}] (${safetyTag})  ${scenario.prompt}\n`);
    }
    return;
  }

  const report = await runHarnessDiscoveryEval(options);
  const markdown = renderDiscoveryMarkdownMatrix(report);

  if (options.outPath) {
    mkdirSync(dirname(resolve(options.outPath)), { recursive: true });
    if (options.outPath.endsWith(".md")) {
      writeFileSync(options.outPath, markdown, "utf8");
    } else {
      writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(markdown);
  }
}

if (import.meta.main) {
  await main();
}
