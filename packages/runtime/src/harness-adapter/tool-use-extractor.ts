import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { unwrapAntigravityToolArgs } from "@openscout/agent-sessions";

import { claudeProjectRoots } from "../claude-projects.js";
import { redactSecrets } from "../continuation/redact.js";
import type { RuntimeEnv } from "../portable-types.js";
import { formatToolCall, oneLine, parseMaybeJson } from "../tail/tool-format.js";

export const TOOL_USE_HARNESSES = [
  "claude",
  "codex",
  "antigravity",
  "kimi",
  "grok",
  "pi",
  "opencode",
] as const;

export type ToolUseHarness = (typeof TOOL_USE_HARNESSES)[number];

export type ToolCategory =
  | "mcp"
  | "shell"
  | "file_read"
  | "file_write"
  | "search"
  | "agent"
  | "other";

export type ToolCallStatus = "ok" | "error" | "invoked";

/**
 * Raw agent CLI binaries tracked in revealed-preference analytics against
 * structured Scout MCP / Scout CLI usage. Kept inside `harness-adapter/` so
 * core modules never embed hardcoded harness literals.
 */
export const RAW_HARNESS_CLI_BINS: readonly string[] = [
  "claude",
  "codex",
  "grok",
  "kimi",
  "agy",
  "antigravity",
  "opencode",
  "pi",
  "cursor",
  "devin",
];

const RAW_HARNESS_CLI_BIN_SET: ReadonlySet<string> = new Set(RAW_HARNESS_CLI_BINS);

export function isRawHarnessCliBinary(bin: string | null | undefined): boolean {
  if (!bin) return false;
  return RAW_HARNESS_CLI_BIN_SET.has(bin.trim().toLowerCase());
}

export function normalizeToolUseHarness(value: string | null | undefined): ToolUseHarness | null {
  const trimmed = value?.trim().toLowerCase().replace(/_/gu, "-");
  if (!trimmed) return null;
  if (trimmed === "claude-code") return "claude";
  if (trimmed === "codex-app-server") return "codex";
  if (trimmed === "agy" || trimmed === "antigravity-acp" || trimmed === "google-antigravity") {
    return "antigravity";
  }
  if (trimmed === "kimi-acp" || trimmed === "kimi-code") return "kimi";
  if (trimmed === "grok-acp") return "grok";
  if (trimmed === "pi-rpc") return "pi";
  if (trimmed === "opencode-acp") return "opencode";
  return (TOOL_USE_HARNESSES as readonly string[]).includes(trimmed)
    ? (trimmed as ToolUseHarness)
    : null;
}

export type ToolUseSessionRoot = {
  harness: ToolUseHarness;
  root: string;
};

export type DiscoveredToolUseFile = {
  harness: ToolUseHarness;
  path: string;
  format: "jsonl" | "opencode_sqlite";
  mtimeMs: number;
  size: number;
};

export type DiscoverToolUseFilesOptions = {
  sinceMs?: number;
  harnesses?: readonly string[];
  roots?: readonly ToolUseSessionRoot[];
  homeDir?: string;
  env?: RuntimeEnv;
};

export type HarnessSidecarMetadata = {
  sessionId: string | null;
  projectRoot: string | null;
  model: string | null;
};

export type FileExtractionContext = {
  harness: ToolUseHarness;
  filePath: string;
  sessionId: string;
  projectRoot: string | null;
  model: string | null;
  fallbackTs: number;
};

export type ExtractedToolCall = {
  /** Stable per-call id (or null if derived from file/line/ordinal). */
  callId: string | null;
  ts: number;
  toolName: string;
  toolCategory: ToolCategory;
  mcpServer: string | null;
  commandBin: string | null;
  status: ToolCallStatus;
  summary: string | null;
  model: string | null;
  sessionId: string | null;
  projectRoot: string | null;
};

export type ExtractedToolStatusUpdate = {
  callId: string;
  status: ToolCallStatus;
};

export type ExtractedLineResult = {
  calls: ExtractedToolCall[];
  statusUpdates: ExtractedToolStatusUpdate[];
  sessionId?: string | null;
  projectRoot?: string | null;
  model?: string | null;
};

const ANTIGRAVITY_UUID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value < 1e12 ? value * 1000 : value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return null;
}

export function defaultToolUseSessionRoots(options: {
  homeDir?: string;
  env?: RuntimeEnv;
} = {}): ToolUseSessionRoot[] {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? env.HOME?.trim() ?? homedir();
  const kimiHome = env.KIMI_CODE_HOME?.trim() || join(home, ".kimi-code");
  const antigravityConfigured = env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT?.trim();
  const antigravityRoots = antigravityConfigured
    ? [join(antigravityConfigured, "brain")]
    : [
      join(home, ".gemini", "antigravity-cli", "brain"),
      join(home, ".gemini", "antigravity", "brain"),
      join(home, ".gemini", "antigravity-ide", "brain"),
    ];
  const claudeOverride = env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT?.trim() || undefined;
  const claudeRoots = claudeProjectRoots(home, claudeOverride);
  const opencodeDataDir = env.OPENSCOUT_TAIL_OPENCODE_DATA_DIR?.trim()
    || join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), "opencode");

  const candidates: ToolUseSessionRoot[] = [
    ...claudeRoots.map(({ root }) => ({ harness: "claude" as const, root })),
    {
      harness: "codex",
      root: env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT?.trim() || join(home, ".codex", "sessions"),
    },
    {
      harness: "codex",
      root: join(home, ".openai-codex", "sessions"),
    },
    ...antigravityRoots.map((root) => ({ harness: "antigravity" as const, root })),
    {
      harness: "kimi",
      root: env.OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT?.trim() || join(kimiHome, "sessions"),
    },
    {
      harness: "grok",
      root: env.OPENSCOUT_TAIL_GROK_SESSIONS_ROOT?.trim() || join(home, ".grok", "sessions"),
    },
    {
      harness: "pi",
      root: env.OPENSCOUT_TAIL_PI_SESSIONS_ROOT?.trim() || join(home, ".pi", "agent", "sessions"),
    },
    {
      harness: "opencode",
      root: opencodeDataDir,
    },
  ];

  const deduped: ToolUseSessionRoot[] = [];
  const seen = new Set<string>();
  for (const entry of candidates) {
    const key = `${entry.harness}:${resolve(entry.root)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }
  return deduped;
}

function matchHarnessTranscriptFile(
  harness: ToolUseHarness,
  entryName: string,
): "jsonl" | "opencode_sqlite" | null {
  switch (harness) {
    case "claude":
    case "codex":
    case "pi":
      return entryName.endsWith(".jsonl") ? "jsonl" : null;
    case "antigravity":
      // Index the compact transcript spine once (never duplicate with transcript_full.jsonl).
      return entryName === "transcript.jsonl" ? "jsonl" : null;
    case "kimi":
      return entryName === "wire.jsonl" ? "jsonl" : null;
    case "grok":
      return entryName === "updates.jsonl" ? "jsonl" : null;
    case "opencode":
      if (entryName === "opencode.db" || /^opencode-[\w.-]+\.db$/u.test(entryName)) {
        return "opencode_sqlite";
      }
      return entryName.endsWith(".jsonl") ? "jsonl" : null;
  }
}

export function discoverToolUseSessionFiles(
  options: DiscoverToolUseFilesOptions = {},
): DiscoveredToolUseFile[] {
  const harnessSet = options.harnesses && options.harnesses.length > 0
    ? new Set(
      options.harnesses
        .map((h) => normalizeToolUseHarness(h))
        .filter((h): h is ToolUseHarness => h !== null),
    )
    : null;

  const roots = (options.roots ?? defaultToolUseSessionRoots({
    homeDir: options.homeDir,
    env: options.env,
  })).filter((entry) => existsSync(entry.root) && (!harnessSet || harnessSet.has(entry.harness)));

  const sinceMs = typeof options.sinceMs === "number" && Number.isFinite(options.sinceMs)
    ? options.sinceMs
    : undefined;

  const discovered: DiscoveredToolUseFile[] = [];
  const seenFiles = new Set<string>();

  for (const { harness, root } of roots) {
    const stack: string[] = [root];
    const visitedDirs = new Set<string>();

    while (stack.length > 0) {
      const dir = stack.pop()!;
      const resolvedDir = resolve(dir);
      if (visitedDirs.has(resolvedDir)) continue;
      visitedDirs.add(resolvedDir);

      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }

      for (const entry of entries) {
        const fullPath = join(dir, entry);
        let lstats;
        try {
          lstats = lstatSync(fullPath);
        } catch {
          continue;
        }
        if (lstats.isSymbolicLink()) continue;
        if (lstats.isDirectory()) {
          // For OpenCode data dirs, don't recurse into huge non-session asset dirs.
          if (harness === "opencode" && (entry === "node_modules" || entry === "log" || entry === "cache")) {
            continue;
          }
          stack.push(fullPath);
          continue;
        }
        if (!lstats.isFile()) continue;

        const format = matchHarnessTranscriptFile(harness, entry);
        if (!format) continue;

        let stats = lstats;
        try {
          stats = statSync(fullPath);
        } catch {
          continue;
        }

        const mtimeMs = Math.floor(stats.mtimeMs);
        if (sinceMs !== undefined && mtimeMs < sinceMs) continue;

        const normalizedPath = resolve(fullPath);
        if (seenFiles.has(normalizedPath)) continue;
        seenFiles.add(normalizedPath);

        discovered.push({
          harness,
          path: normalizedPath,
          format,
          mtimeMs,
          size: stats.size,
        });
      }
    }
  }

  return discovered.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function decodePiProjectDir(dirName: string): string | null {
  if (!dirName.startsWith("--") || !dirName.endsWith("--")) return null;
  const inner = dirName.slice(2, -2);
  if (!inner) return null;
  return `/${inner.replace(/-/gu, "/")}`;
}

export function readHarnessSidecarMetadata(
  harness: ToolUseHarness,
  filePath: string,
): HarnessSidecarMetadata {
  const fileBase = basename(filePath).replace(/\.jsonl$/u, "");

  if (harness === "kimi") {
    // .../session_<id>/agents/<agentId>/wire.jsonl
    const agentId = basename(dirname(filePath));
    const sessionDir = dirname(dirname(dirname(filePath)));
    const parentSessionId = basename(sessionDir);
    const sessionId = agentId === "main" ? parentSessionId : `${parentSessionId}:${agentId}`;
    let projectRoot: string | null = null;
    try {
      const state = asRecord(JSON.parse(readFileSync(join(sessionDir, "state.json"), "utf8")));
      projectRoot = asString(state?.cwd) ?? asString(state?.workDir) ?? null;
    } catch {
      // state.json may not exist
    }
    return { sessionId, projectRoot, model: null };
  }

  if (harness === "antigravity") {
    // .../<uuid>/.system_generated/logs/transcript.jsonl OR .../<uuid>/transcript.jsonl
    const segments = filePath.split(/[\\/]+/u);
    const uuidSegment = [...segments].reverse().find((seg) => ANTIGRAVITY_UUID_RE.test(seg)) ?? null;
    return {
      sessionId: uuidSegment ?? basename(dirname(filePath)) ?? fileBase,
      projectRoot: null,
      model: null,
    };
  }

  if (harness === "grok") {
    // ~/.grok/sessions/<sessionId>/updates.jsonl
    const sessionDir = dirname(filePath);
    const sessionId = basename(sessionDir) || fileBase;
    let projectRoot: string | null = null;
    let model: string | null = null;
    try {
      const metaPath = join(sessionDir, "metadata.json");
      if (existsSync(metaPath)) {
        const meta = asRecord(JSON.parse(readFileSync(metaPath, "utf8")));
        projectRoot = asString(meta?.cwd) ?? asString(meta?.workspace) ?? null;
        model = asString(meta?.model) ?? null;
      }
    } catch {
      // ignore missing sidecar
    }
    return { sessionId, projectRoot, model };
  }

  if (harness === "pi") {
    const parentDir = basename(dirname(filePath));
    const sepIndex = fileBase.lastIndexOf("_");
    const sessionId = sepIndex >= 0 ? fileBase.slice(sepIndex + 1) : fileBase;
    return {
      sessionId,
      projectRoot: decodePiProjectDir(parentDir),
      model: null,
    };
  }

  return {
    sessionId: fileBase || null,
    projectRoot: null,
    model: null,
  };
}

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "run_command",
  "exec_command",
  "shell_command",
  "shell",
  "local_shell_call",
  "local_shell",
  "terminal",
  "run_shell_command",
  "execute_command",
  "command_execution",
  "exec",
]);

const FILE_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "glob",
  "find_by_name",
  "list_dir",
  "ls",
  "read_notebook",
  "read_resource",
  "list_resources",
]);

const FILE_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "apply_patch",
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "create_file",
  "delete_file",
  "patch",
]);

const SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
  "grep",
  "grep_search",
  "ripgrep",
  "codebase_search",
  "search_web",
  "websearch",
  "web_search",
  "webfetch",
  "web_fetch",
  "read_url_content",
  "find_files",
]);

const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "agent",
  "task",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "spawn_agent",
  "wait_agent",
  "swarm",
  "skill",
  "subagent",
  "run_workflow",
]);

export function normalizeToolName(
  rawName: string,
  rawInput?: unknown,
): { toolName: string; mcpServer: string | null } {
  let name = rawName.trim();
  if (!name) return { toolName: "unknown", mcpServer: null };

  // Strip wrapper namespaces emitted by some harnesses (e.g. default_api:run_command, functions.exec_command).
  if (name.startsWith("default_api:")) {
    name = name.slice("default_api:".length);
  } else if (name.startsWith("functions.")) {
    name = name.slice("functions.".length);
  } else if (name.startsWith("tools.")) {
    name = name.slice("tools.".length);
  }

  const parsedInput = asRecord(parseMaybeJson(rawInput));

  // Unwrap lazy MCP dispatcher tools (e.g. Antigravity call_mcp_tool({ ServerName, ToolName })).
  if (name === "call_mcp_tool" && parsedInput) {
    const serverName = asString(parsedInput.ServerName) ?? asString(parsedInput.serverName) ?? asString(parsedInput.server);
    const innerTool = asString(parsedInput.ToolName) ?? asString(parsedInput.toolName) ?? asString(parsedInput.tool);
    if (serverName && innerTool) {
      return {
        toolName: `mcp__${serverName}__${innerTool}`,
        mcpServer: serverName,
      };
    }
    if (serverName) {
      return {
        toolName: name,
        mcpServer: serverName,
      };
    }
  }

  // Standard MCP naming: mcp__<server>__<tool>
  const doubleUnderscore = /^mcp__([^_](?:[^_]|_(?!_))*)__(.+)$/u.exec(name);
  if (doubleUnderscore?.[1]) {
    return { toolName: name, mcpServer: doubleUnderscore[1] };
  }

  // Alternate MCP naming: mcp:<server>:<tool> or mcp.<server>.<tool>
  const delimited = /^mcp[:.]([^:.]+)[:.](.+)$/u.exec(name);
  if (delimited?.[1]) {
    return { toolName: name, mcpServer: delimited[1] };
  }

  // Fallback for mcp_tool_call with explicit server field.
  if (parsedInput && (name === "mcp_tool_call" || name.startsWith("mcp_"))) {
    const explicitServer = asString(parsedInput.server) ?? asString(parsedInput.serverName);
    if (explicitServer) {
      const explicitTool = asString(parsedInput.tool) ?? asString(parsedInput.toolName);
      return {
        toolName: explicitTool ? `mcp__${explicitServer}__${explicitTool}` : name,
        mcpServer: explicitServer,
      };
    }
  }

  return { toolName: name, mcpServer: null };
}

export function classifyToolCategory(
  toolName: string,
  mcpServer: string | null,
): ToolCategory {
  if (mcpServer) return "mcp";
  const lower = toolName.toLowerCase();
  if (SHELL_TOOL_NAMES.has(lower)) return "shell";
  if (FILE_READ_TOOL_NAMES.has(lower)) return "file_read";
  if (FILE_WRITE_TOOL_NAMES.has(lower)) return "file_write";
  if (SEARCH_TOOL_NAMES.has(lower)) return "search";
  if (AGENT_TOOL_NAMES.has(lower)) return "agent";
  return "other";
}

function isShellExecutionTool(toolName: string, mcpServer: string | null): boolean {
  if (mcpServer) return false;
  return SHELL_TOOL_NAMES.has(toolName.toLowerCase());
}

/**
 * Simple shell tokenizer that splits a command string into argv tokens while
 * respecting single/double quotes and backslash escapes. Never executes anything.
 */
function tokenizeShellCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const pushCurrent = () => {
    if (current.length > 0) {
      tokens.push(current);
      current = "";
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "&" && command[i + 1] === "&") {
        pushCurrent();
        tokens.push("&&");
        i += 1;
        continue;
      }
      if (ch === "|" && command[i + 1] === "|") {
        pushCurrent();
        tokens.push("||");
        i += 1;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "\n") {
        pushCurrent();
        tokens.push(ch === "\n" ? ";" : ch);
        continue;
      }
      if (/\s/u.test(ch)) {
        pushCurrent();
        continue;
      }
    }
    current += ch;
  }
  pushCurrent();
  return tokens;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const SAFE_BIN_RE = /^[A-Za-z0-9._@+-]{1,64}$/u;
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const PRELUDE_BUILTINS = new Set(["cd", "pushd", "popd", "export", "set", "unset", "umask", "true", "ulimit"]);

function basenameOfToken(token: string): string {
  const trimmed = token.trim();
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function extractBinaryFromTokens(tokens: string[], depth = 0): string | null {
  if (depth > 4 || tokens.length === 0) return null;

  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === "&&" || tok === "||" || tok === ";" || tok === "|") {
      idx += 1;
      continue;
    }
    if (ENV_ASSIGN_RE.test(tok)) {
      idx += 1;
      continue;
    }

    const base = basenameOfToken(tok).toLowerCase();

    // Skip trivial shell preludes like `cd /repo && git status` or `set -e && bun test`.
    if (PRELUDE_BUILTINS.has(base)) {
      let sep = idx + 1;
      while (sep < tokens.length && tokens[sep] !== "&&" && tokens[sep] !== ";" && tokens[sep] !== "||") {
        sep += 1;
      }
      if (sep < tokens.length) {
        idx = sep + 1;
        continue;
      }
      return SAFE_BIN_RE.test(base) ? base : null;
    }

    // Unwrap `sh/bash/zsh -lc "..."` or `-c "..."`
    if (SHELL_WRAPPERS.has(base)) {
      let argIdx = idx + 1;
      while (argIdx < tokens.length && tokens[argIdx]!.startsWith("-")) {
        const flag = tokens[argIdx]!;
        argIdx += 1;
        if (/^-[a-zA-Z]*c$/u.test(flag) && argIdx < tokens.length) {
          const inner = extractBinaryFromTokens(tokenizeShellCommand(tokens[argIdx]!), depth + 1);
          if (inner) return inner;
        }
      }
      return base;
    }

    // Unwrap transparent process wrappers: env, sudo, nohup, time, command, exec, nice, timeout.
    if (base === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const next = tokens[idx]!;
        if (next === "-u" || next === "-C" || next === "-S") {
          idx += 2;
          continue;
        }
        if (next.startsWith("-") || ENV_ASSIGN_RE.test(next)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === "timeout" || base === "gtimeout") {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
        const flag = tokens[idx]!;
        idx += 1;
        if (flag === "-k" || flag === "-s" || flag === "--signal" || flag === "--kill-after") {
          idx += 1;
        }
      }
      // Skip duration token (e.g. "30", "30s", "5m")
      if (idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/u.test(tokens[idx]!)) {
        idx += 1;
      }
      continue;
    }

    if (base === "sudo" || base === "nohup" || base === "time" || base === "command" || base === "exec" || base === "nice") {
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
        const flag = tokens[idx]!;
        idx += 1;
        if ((base === "sudo" && (flag === "-u" || flag === "-g")) || (base === "nice" && flag === "-n")) {
          idx += 1;
        }
      }
      continue;
    }

    if (SAFE_BIN_RE.test(base) && !base.startsWith("-")) {
      return base;
    }
    return null;
  }

  return null;
}

function extractCodeModeCommandLiteral(code: string): string | null {
  const match = /\b(?:cmd|command)\s*:\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')/u.exec(code);
  const raw = match?.[1] ?? match?.[2];
  if (!raw) return null;
  if (match?.[1] !== undefined) {
    try {
      return JSON.parse(`"${raw}"`) as string;
    } catch {
      return raw;
    }
  }
  return raw;
}

function extractRawShellCommand(toolName: string, rawInput: unknown): string | string[] | null {
  const parsed = parseMaybeJson(rawInput);
  const isCodeExec = toolName.toLowerCase() === "exec";
  if (typeof parsed === "string") {
    if (!parsed.trim()) return null;
    if (isCodeExec) {
      return extractCodeModeCommandLiteral(parsed);
    }
    return parsed;
  }
  const obj = asRecord(parsed);
  if (!obj) return null;

  for (const key of ["CommandLine", "command", "cmd", "script"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val;
    if (Array.isArray(val)) {
      const parts = val.filter((item): item is string => typeof item === "string" && item.length > 0);
      if (parts.length > 0) return parts;
    }
  }

  // Codex local_shell_call action: { type: "exec", command: ["bash", "-lc", "..."] }
  const action = asRecord(obj.action);
  if (action) {
    const nested = extractRawShellCommand(toolName, action);
    if (nested) return nested;
  }

  // Code-mode exec wrapper: `{ code: "tools.exec_command({ cmd: '...' })" }`
  const code = asString(obj.code) ?? asString(obj.input);
  if (code) {
    const extracted = extractCodeModeCommandLiteral(code);
    if (extracted) return extracted;
  }

  return null;
}

/**
 * Safely extract only the executable binary token (never arguments, env values,
 * or secrets) for shell/command execution tools.
 */
export function extractCommandBin(
  toolName: string,
  mcpServer: string | null,
  rawInput: unknown,
): string | null {
  if (!isShellExecutionTool(toolName, mcpServer)) return null;
  const rawCommand = extractRawShellCommand(toolName, rawInput);
  if (!rawCommand) return null;

  if (Array.isArray(rawCommand)) {
    return extractBinaryFromTokens(rawCommand);
  }
  return extractBinaryFromTokens(tokenizeShellCommand(rawCommand));
}

export function summarizeToolCallSafe(
  toolName: string,
  rawInput: unknown,
): string | null {
  try {
    const formatted = formatToolCall(toolName, rawInput);
    const redacted = redactSecrets(formatted);
    const clean = oneLine(redacted, 160);
    return clean || null;
  } catch {
    return oneLine(redactSecrets(toolName), 160) || null;
  }
}

function makeCall(
  rawName: string,
  rawInput: unknown,
  opts: {
    callId?: string | null;
    ts: number;
    status?: ToolCallStatus;
    model?: string | null;
    sessionId?: string | null;
    projectRoot?: string | null;
    explicitMcpServer?: string | null;
  },
): ExtractedToolCall {
  const normalized = normalizeToolName(rawName, rawInput);
  const mcpServer = normalized.mcpServer ?? opts.explicitMcpServer ?? null;
  const toolName = normalized.toolName;
  const toolCategory = classifyToolCategory(toolName, mcpServer);
  const commandBin = extractCommandBin(toolName, mcpServer, rawInput);
  const summary = summarizeToolCallSafe(toolName, rawInput);

  return {
    callId: opts.callId ?? null,
    ts: opts.ts,
    toolName,
    toolCategory,
    mcpServer,
    commandBin,
    status: opts.status ?? "invoked",
    summary,
    model: opts.model ?? null,
    sessionId: opts.sessionId ?? null,
    projectRoot: opts.projectRoot ?? null,
  };
}

function extractClaudeRecord(
  obj: Record<string, unknown>,
  ctx: FileExtractionContext,
): ExtractedLineResult {
  const type = String(obj.type ?? "");
  const ts = parseTimestampMs(obj.timestamp) ?? ctx.fallbackTs;
  const sessionId = asString(obj.sessionId) ?? asString(obj.session_id) ?? undefined;
  const projectRoot = asString(obj.cwd) ?? undefined;
  const message = asRecord(obj.message);
  const model = asString(message?.model) ?? asString(obj.model) ?? undefined;
  const calls: ExtractedToolCall[] = [];
  const statusUpdates: ExtractedToolStatusUpdate[] = [];

  if (type === "assistant") {
    const content = message?.content ?? obj.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        const rec = asRecord(block);
        if (!rec || rec.type !== "tool_use") continue;
        const rawName = asString(rec.name) ?? "tool";
        calls.push(makeCall(rawName, rec.input ?? {}, {
          callId: asString(rec.id),
          ts,
          model: model ?? ctx.model,
          sessionId: sessionId ?? ctx.sessionId,
          projectRoot: projectRoot ?? ctx.projectRoot,
        }));
      }
    }
  } else if (type === "tool_use") {
    const rawName = asString(obj.name) ?? "tool";
    calls.push(makeCall(rawName, obj.input ?? {}, {
      callId: asString(obj.id),
      ts,
      model: model ?? ctx.model,
      sessionId: sessionId ?? ctx.sessionId,
      projectRoot: projectRoot ?? ctx.projectRoot,
    }));
  } else if (type === "user") {
    const content = message?.content ?? obj.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        const rec = asRecord(block);
        if (!rec || rec.type !== "tool_result") continue;
        const callId = asString(rec.tool_use_id);
        if (!callId) continue;
        statusUpdates.push({
          callId,
          status: rec.is_error === true ? "error" : "ok",
        });
      }
    }
  } else if (type === "tool_result") {
    const callId = asString(obj.tool_use_id);
    if (callId) {
      statusUpdates.push({
        callId,
        status: obj.is_error === true ? "error" : "ok",
      });
    }
  }

  return { calls, statusUpdates, sessionId, projectRoot, model };
}

function extractCodexRecord(
  obj: Record<string, unknown>,
  ctx: FileExtractionContext,
): ExtractedLineResult {
  const entryType = String(obj.type ?? "");
  const payload = asRecord(obj.payload) ?? obj;
  const payloadType = entryType === "response_item" || entryType === "event_msg"
    ? String(payload.type ?? "")
    : entryType;
  const ts = parseTimestampMs(obj.timestamp) ?? parseTimestampMs(payload.timestamp) ?? ctx.fallbackTs;

  if (entryType === "session_meta") {
    return {
      calls: [],
      statusUpdates: [],
      sessionId: asString(payload.id) ?? undefined,
      projectRoot: asString(payload.cwd) ?? undefined,
      model: asString(payload.model) ?? undefined,
    };
  }

  if (entryType === "turn_context") {
    return {
      calls: [],
      statusUpdates: [],
      projectRoot: asString(payload.cwd) ?? undefined,
      model: asString(payload.model) ?? undefined,
    };
  }

  const calls: ExtractedToolCall[] = [];
  const statusUpdates: ExtractedToolStatusUpdate[] = [];

  if (payloadType === "function_call" || payloadType === "custom_tool_call") {
    const rawName = asString(payload.name) ?? payloadType;
    const rawInput = payload.arguments ?? payload.input ?? payload.args ?? {};
    calls.push(makeCall(rawName, rawInput, {
      callId: asString(payload.call_id) ?? asString(payload.id),
      ts,
      model: ctx.model,
      sessionId: ctx.sessionId,
      projectRoot: ctx.projectRoot,
    }));
  } else if (payloadType === "local_shell_call") {
    const rawInput = payload.action ?? payload;
    calls.push(makeCall("local_shell_call", rawInput, {
      callId: asString(payload.call_id) ?? asString(payload.id),
      ts,
      model: ctx.model,
      sessionId: ctx.sessionId,
      projectRoot: ctx.projectRoot,
    }));
  } else if (payloadType === "web_search_call") {
    calls.push(makeCall("web_search", payload.action ?? payload, {
      callId: asString(payload.call_id) ?? asString(payload.id),
      ts,
      model: ctx.model,
      sessionId: ctx.sessionId,
      projectRoot: ctx.projectRoot,
    }));
  } else if (payloadType === "mcp_tool_call") {
    const server = asString(payload.server);
    const tool = asString(payload.tool) ?? asString(payload.name) ?? "mcp_tool_call";
    const rawName = server ? `mcp__${server}__${tool}` : tool;
    calls.push(makeCall(rawName, payload.arguments ?? payload.input ?? {}, {
      callId: asString(payload.call_id) ?? asString(payload.id),
      ts,
      model: ctx.model,
      sessionId: ctx.sessionId,
      projectRoot: ctx.projectRoot,
      explicitMcpServer: server,
    }));
  } else if (
    payloadType === "function_call_output"
    || payloadType === "custom_tool_call_output"
    || payloadType === "local_shell_call_output"
  ) {
    const callId = asString(payload.call_id) ?? asString(payload.id);
    if (callId) {
      const outputStr = typeof payload.output === "string" ? payload.output : "";
      const isErr = payload.is_error === true
        || (typeof payload.exit_code === "number" && payload.exit_code !== 0)
        || /Process exited with code [1-9]/u.test(outputStr);
      statusUpdates.push({
        callId,
        status: isErr ? "error" : "ok",
      });
    }
  }

  return { calls, statusUpdates };
}

function extractAntigravityRecord(
  obj: Record<string, unknown>,
  ctx: FileExtractionContext,
): ExtractedLineResult {
  const type = String(obj.type ?? "");
  const ts = parseTimestampMs(obj.created_at) ?? parseTimestampMs(obj.timestamp) ?? ctx.fallbackTs;
  const model = asString(obj.model) ?? undefined;
  const projectRoot = asString(obj.cwd) ?? asString(obj.workspace) ?? undefined;
  const calls: ExtractedToolCall[] = [];

  if (type === "PLANNER_RESPONSE" && Array.isArray(obj.tool_calls)) {
    for (const rawCall of obj.tool_calls) {
      const call = asRecord(rawCall);
      if (!call) continue;
      const rawName = asString(call.name);
      if (!rawName) continue;
      // Antigravity transcript.jsonl serializes each arg value as a JSON string
      // (e.g. ServerName: "\"scout\"", CommandLine: "\"git status\"").
      const rawInput = unwrapAntigravityToolArgs(call.args ?? call.arguments ?? call.input ?? {});
      calls.push(makeCall(rawName, rawInput, {
        callId: asString(call.id),
        ts,
        model: model ?? ctx.model,
        sessionId: ctx.sessionId,
        projectRoot: projectRoot ?? ctx.projectRoot,
      }));
    }
  }

  return { calls, statusUpdates: [], model, projectRoot };
}

function extractKimiRecord(
  obj: Record<string, unknown>,
  ctx: FileExtractionContext,
): ExtractedLineResult {
  const type = String(obj.type ?? "");
  const ts = parseTimestampMs(obj.time) ?? parseTimestampMs(obj.timestamp) ?? ctx.fallbackTs;
  const calls: ExtractedToolCall[] = [];
  const statusUpdates: ExtractedToolStatusUpdate[] = [];
  let model: string | undefined;

  if (type === "metadata" || type === "config.update") {
    model = asString(obj.model) ?? asString(asRecord(obj.config)?.model) ?? undefined;
  }

  if (type === "context.append_loop_event") {
    const event = asRecord(obj.event);
    const eventType = String(event?.type ?? "");
    if (eventType === "tool.call" && event) {
      const rawName = asString(event.name) ?? "tool";
      calls.push(makeCall(rawName, event.args ?? event.input ?? {}, {
        callId: asString(event.toolCallId) ?? asString(event.uuid),
        ts,
        model: ctx.model,
        sessionId: ctx.sessionId,
        projectRoot: ctx.projectRoot,
      }));
    } else if (eventType === "tool.result" && event) {
      const callId = asString(event.toolCallId);
      if (callId) {
        const res = asRecord(event.result);
        const isErr = res?.isError === true || res?.ok === false || Boolean(res?.error);
        statusUpdates.push({ callId, status: isErr ? "error" : "ok" });
      }
    }
  }

  return { calls, statusUpdates, model };
}

function extractGrokRecord(
  obj: Record<string, unknown>,
  ctx: FileExtractionContext,
): ExtractedLineResult {
  const params = asRecord(obj.params);
  const update = asRecord(params?.update);
  const kind = String(update?.sessionUpdate ?? "");
  const ts = parseTimestampMs(obj.timestamp) ?? parseTimestampMs(update?.timestamp) ?? ctx.fallbackTs;
  const calls: ExtractedToolCall[] = [];
  const statusUpdates: ExtractedToolStatusUpdate[] = [];

  if (kind === "tool_call" && update) {
    const rawName = asString(update.title) ?? asString(update.name) ?? "tool";
    const rawInput = update.rawInput ?? update.input ?? {};
    calls.push(makeCall(rawName, rawInput, {
      callId: asString(update.toolCallId),
      ts,
      model: ctx.model,
      sessionId: ctx.sessionId,
      projectRoot: ctx.projectRoot,
    }));
  } else if (kind === "tool_call_update" && update) {
    const callId = asString(update.toolCallId);
    const rawStatus = asString(update.status)?.toLowerCase();
    if (callId && (rawStatus === "completed" || rawStatus === "failed" || rawStatus === "error")) {
      statusUpdates.push({
        callId,
        status: rawStatus === "completed" ? "ok" : "error",
      });
    }
  }

  return { calls, statusUpdates };
}

function extractPiRecord(
  obj: Record<string, unknown>,
  ctx: FileExtractionContext,
): ExtractedLineResult {
  const type = String(obj.type ?? "");
  const ts = parseTimestampMs(obj.timestamp) ?? ctx.fallbackTs;
  const calls: ExtractedToolCall[] = [];
  const statusUpdates: ExtractedToolStatusUpdate[] = [];

  if (type === "session" || type === "session_meta") {
    return {
      calls,
      statusUpdates,
      sessionId: asString(obj.id) ?? undefined,
      projectRoot: asString(obj.cwd) ?? undefined,
      model: asString(obj.model) ?? undefined,
    };
  }

  if (type === "message") {
    const message = asRecord(obj.message);
    if (!message) return { calls, statusUpdates };
    const role = String(message.role ?? "");
    const msgTs = parseTimestampMs(message.timestamp) ?? ts;
    const model = asString(message.model) ?? undefined;
    if (role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        const rec = asRecord(block);
        if (!rec || (rec.type !== "toolCall" && rec.type !== "tool_use")) continue;
        const rawName = asString(rec.name) ?? "tool";
        calls.push(makeCall(rawName, rec.arguments ?? rec.input ?? {}, {
          callId: asString(rec.id),
          ts: msgTs,
          model: model ?? ctx.model,
          sessionId: ctx.sessionId,
          projectRoot: ctx.projectRoot,
        }));
      }
    } else if (role === "toolResult") {
      const callId = asString(message.toolCallId);
      if (callId) {
        statusUpdates.push({
          callId,
          status: message.isError === true ? "error" : "ok",
        });
      }
    }
    return { calls, statusUpdates, model };
  }

  return { calls, statusUpdates };
}

function extractGenericRecord(
  obj: Record<string, unknown>,
  ctx: FileExtractionContext,
): ExtractedLineResult {
  const ts = parseTimestampMs(obj.timestamp) ?? parseTimestampMs(obj.ts) ?? ctx.fallbackTs;
  const calls: ExtractedToolCall[] = [];

  const directToolName = asString(obj.toolName) ?? asString(obj.tool_name);
  if (directToolName) {
    calls.push(makeCall(directToolName, obj.input ?? obj.arguments ?? obj.args ?? {}, {
      callId: asString(obj.callId) ?? asString(obj.id),
      ts,
      model: asString(obj.model) ?? ctx.model,
      sessionId: asString(obj.sessionId) ?? ctx.sessionId,
      projectRoot: asString(obj.cwd) ?? ctx.projectRoot,
    }));
  }

  return { calls, statusUpdates: [] };
}

export function extractToolUseFromJsonRecord(
  harness: ToolUseHarness,
  obj: Record<string, unknown>,
  ctx: FileExtractionContext,
): ExtractedLineResult {
  let result: ExtractedLineResult;
  switch (harness) {
    case "claude":
      result = extractClaudeRecord(obj, ctx);
      break;
    case "codex":
      result = extractCodexRecord(obj, ctx);
      break;
    case "antigravity":
      result = extractAntigravityRecord(obj, ctx);
      break;
    case "kimi":
      result = extractKimiRecord(obj, ctx);
      break;
    case "grok":
      result = extractGrokRecord(obj, ctx);
      break;
    case "pi":
      result = extractPiRecord(obj, ctx);
      break;
    case "opencode":
      result = extractGenericRecord(obj, ctx);
      break;
  }

  if (result.calls.length === 0 && result.statusUpdates.length === 0) {
    const fallback = extractGenericRecord(obj, ctx);
    if (fallback.calls.length > 0) {
      return {
        ...result,
        calls: fallback.calls,
      };
    }
  }
  return result;
}
