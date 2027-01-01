/**
 * Scout Hub connector for OpenAI Codex Cloud.
 *
 * Supports Codex CLI 0.180+ (`codex exec --cloud --json` and
 * `codex exec resume --cloud <thread_id> --json`) for live multi-turn cloud
 * threads with zero local secrets (uses the user's ChatGPT login via the CLI),
 * while staying compatible with legacy `codex cloud` (`0.162.x`) diff/apply/list.
 *
 * Under <OPENSCOUT_HOME>/hub:
 *   codex-cloud.json         label, optional defaultEnvId, and codexBin (0600)
 *   codex-cloud.state.json   per-task sync watermark (0600)
 *   codex-cloud.status.json  what the last pull pass did
 *   codex-cloud/<label>/<id>.jsonl         normalized + Codex JSONL events
 *   codex-cloud/<label>/<id>.session.json  title, status, env, model, diff stats
 *   codex-cloud/<label>/<id>.diff          cached unified diff when available
 */

import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  resolveCodexCloudMirrorRoot,
  resolveHubHome,
  type CodexCloudSessionMeta,
} from "./state.js";
import {
  canonicalCloudStartFingerprint,
  createCloudStartIdempotencyGuard,
  parseCloudStartIdempotencyKey,
} from "./cloud-start-idempotency.js";
import { CODEX_CLI_BINARY_NAME } from "../harness-adapter/runtime-descriptors.js";

const CONFIG_FILE = "codex-cloud.json";
const STATE_FILE = "codex-cloud.state.json";
const STATUS_FILE = "codex-cloud.status.json";
const LOCK_DIR = "codex-cloud.lock";
const LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const TASK_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{1,127}$/iu;
const LOCK_STALE_MS = 5 * 60_000;
const DEFAULT_POLL_MS = 15_000;
const CLI_TIMEOUT_MS = 120_000;
const CLOUD_TURN_TIMEOUT_MS = 600_000;

export type CodexCloudConfig = {
  v: 1;
  label: string;
  defaultEnvId: string | null;
  codexBin?: string;
  createdAt: string;
};

export type CodexCloudExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type CodexCloudExecFn = (
  bin: string,
  args: string[],
  options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
    onStdoutLine?: (line: string) => void;
  },
) => Promise<CodexCloudExecResult>;

export type CodexCloudTaskRecord = {
  id: string;
  title: string | null;
  status: string;
  url: string | null;
  environmentId: string | null;
  environmentLabel: string | null;
  branch: string | null;
  summary: string | null;
  filesChanged: number | null;
  linesAdded: number | null;
  linesRemoved: number | null;
  createdAt: string;
  updatedAt: string;
};

export type CodexCloudPullSummary = {
  at: string;
  listed: number;
  changed: number;
  appended: number;
  tasks: string[];
  notes: string[];
  error?: string;
};

export type CodexCloudAuthStatus = {
  loggedIn: boolean;
  authSummary: string | null;
  codexBin?: string;
  error?: string;
};

export type StartCodexCloudTaskResult =
  | {
      ok: true;
      taskId: string;
      title: string;
      envId: string | null;
      branch: string | null;
      url: string | null;
      label: string;
      reply: string | null;
    }
  | {
      ok: false;
      code: string;
      error: string;
      httpStatus: number;
    };

export type SteerCodexCloudResult =
  | {
      ok: true;
      sessionId: string;
      reply: string | null;
    }
  | {
      ok: false;
      code: string;
      error: string;
      httpStatus: number;
    };

export type CodexCloudDiffResult =
  | {
      ok: true;
      taskId: string;
      diff: string;
      cached: boolean;
    }
  | {
      ok: false;
      code: string;
      error: string;
      httpStatus: number;
    };

export type CodexCloudApplyResult =
  | {
      ok: true;
      taskId: string;
      output: string;
    }
  | {
      ok: false;
      code: string;
      error: string;
      httpStatus: number;
    };

type PullState = {
  v: 1;
  tasks: Record<string, { status: string; updatedAt: string; hasDiff: boolean }>;
};

export function isValidCodexCloudLabel(value: string): boolean {
  return LABEL_PATTERN.test(value.trim());
}

export function isValidCodexCloudTaskId(value: string): boolean {
  const clean = value.trim();
  return Boolean(clean) && basename(clean) === clean && !clean.includes("..") && TASK_ID_PATTERN.test(clean);
}

function writePrivateJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function writePrivateText(path: string, value: string): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, value, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function defaultExecCommand(
  bin: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
    onStdoutLine?: (line: string) => void;
  } = {},
): Promise<CodexCloudExecResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ stdout: "", stderr: "Command aborted.", exitCode: 130 });
  }
  const baseEnv = options.env ?? process.env;
  const binDir = bin.includes("/") ? dirname(bin) : null;
  const execEnv = binDir
    ? { ...baseEnv, PATH: `${binDir}:${baseEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin"}` }
    : baseEnv;
  const cwd = options.cwd ?? (baseEnv.HOME?.trim() || homedir());
  const timeoutMs = options.timeoutMs ?? CLI_TIMEOUT_MS;
  const maxBytes = 16 * 1024 * 1024;
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      env: execEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let lineBuf = "";
    let settled = false;
    let killEscalation: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      killEscalation = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }, 2_000);
      killEscalation.unref?.();
      finish(130, "Command aborted.");
    };
    const finish = (exitCode: number, extraErr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (lineBuf.trim() && options.onStdoutLine) {
        try { options.onStdoutLine(lineBuf.trim()); } catch { /* ignore */ }
      }
      resolve({
        stdout,
        stderr: extraErr ? (stderr ? `${stderr}\n${extraErr}` : extraErr) : stderr,
        exitCode,
      });
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      finish(124, `Command timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = String(chunk);
      if (stdout.length < maxBytes) stdout += text;
      if (options.onStdoutLine) {
        lineBuf += text;
        const lines = lineBuf.split("\n");
        lineBuf = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) {
            try { options.onStdoutLine(trimmed); } catch { /* ignore */ }
          }
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < maxBytes) stderr += String(chunk);
    });
    child.on("error", (err) => {
      if (killEscalation) { clearTimeout(killEscalation); killEscalation = null; }
      finish(1, err.message);
    });
    child.on("close", (code) => {
      if (killEscalation) { clearTimeout(killEscalation); killEscalation = null; }
      finish(typeof code === "number" ? code : 1);
    });
  });
}

function parseSemverTuple(text: string): [number, number, number] | null {
  const match = text.match(/(\d+)\.(\d+)\.(\d+)/u);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
}

function candidateCodexBins(config?: CodexCloudConfig | null, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const push = (value?: string | null) => {
    const trimmed = value?.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  push(config?.codexBin);
  push(env.OPENSCOUT_CODEX_BIN);
  // Check newer fnm-installed codex binaries before falling back to PATH (which may have an older shim).
  const home = env.HOME?.trim() || homedir();
  const fnmDir = join(home, ".local", "share", "fnm", "node-versions");
  try {
    if (existsSync(fnmDir)) {
      const versions = readdirSync(fnmDir).sort().reverse();
      for (const ver of versions) {
        const candidate = join(fnmDir, ver, "installation", "bin", CODEX_CLI_BINARY_NAME);
        if (existsSync(candidate)) push(candidate);
      }
    }
  } catch { /* ignore */ }
  push(CODEX_CLI_BINARY_NAME);
  return out;
}

export async function resolveCodexCloudBin(options: {
  config?: CodexCloudConfig | null;
  env?: NodeJS.ProcessEnv;
  execCommand?: CodexCloudExecFn;
} = {}): Promise<{ bin: string; supportsExecCloud: boolean; version: string | null }> {
  const env = options.env ?? process.env;
  const isCustomExec = Boolean(options.execCommand && options.execCommand !== defaultExecCommand);
  const execFn = options.execCommand ?? defaultExecCommand;
  // In unit tests with a mocked execCommand and no explicit codexBin, don't probe host fnm dirs.
  const candidates = isCustomExec && !options.config?.codexBin && !env.OPENSCOUT_CODEX_BIN
    ? [CODEX_CLI_BINARY_NAME]
    : candidateCodexBins(options.config, env);

  let best: { bin: string; supportsExecCloud: boolean; version: string | null; semver: [number, number, number] | null } | null = null;
  for (const bin of candidates) {
    const ver = await execFn(bin, ["--version"], { env, timeoutMs: 4_000 });
    if (ver.exitCode !== 0) continue;
    const version = (ver.stdout || ver.stderr).trim() || null;
    const semver = version ? parseSemverTuple(version) : null;
    const supportsExecCloud = Boolean(semver && compareSemver(semver, [0, 175, 0]) >= 0);
    if (!best) {
      best = { bin, supportsExecCloud, version, semver };
    } else if (supportsExecCloud && !best.supportsExecCloud) {
      best = { bin, supportsExecCloud, version, semver };
    } else if (semver && best.semver && compareSemver(semver, best.semver) > 0) {
      best = { bin, supportsExecCloud, version, semver };
    }
    if (supportsExecCloud && (bin === options.config?.codexBin || bin === env.OPENSCOUT_CODEX_BIN)) break;
  }
  if (best) return { bin: best.bin, supportsExecCloud: best.supportsExecCloud, version: best.version };
  return { bin: options.config?.codexBin?.trim() || env.OPENSCOUT_CODEX_BIN?.trim() || CODEX_CLI_BINARY_NAME, supportsExecCloud: false, version: null };
}

export function loadCodexCloudConfig(home = resolveHubHome()): CodexCloudConfig | null {
  const path = join(home, CONFIG_FILE);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<CodexCloudConfig>;
  const label = typeof parsed.label === "string" && isValidCodexCloudLabel(parsed.label) ? parsed.label.trim() : "openai";
  return {
    v: 1,
    label,
    defaultEnvId: typeof parsed.defaultEnvId === "string" && parsed.defaultEnvId.trim() ? parsed.defaultEnvId.trim() : null,
    ...(typeof parsed.codexBin === "string" && parsed.codexBin.trim() ? { codexBin: parsed.codexBin.trim() } : {}),
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
  };
}

export function saveCodexCloudConfig(config: CodexCloudConfig, home = resolveHubHome()): void {
  if (!isValidCodexCloudLabel(config.label)) {
    throw new Error(`Invalid Codex Cloud label "${config.label}"`);
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writePrivateJson(join(home, CONFIG_FILE), config);
}

export function removeCodexCloudConfig(home = resolveHubHome()): boolean {
  const path = join(home, CONFIG_FILE);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

export function readCodexCloudStatus(home = resolveHubHome()): CodexCloudPullSummary | null {
  const path = join(home, STATUS_FILE);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as CodexCloudPullSummary;
  } catch {
    return null;
  }
}

function loadPullState(home: string): PullState {
  const path = join(home, STATE_FILE);
  if (!existsSync(path)) return { v: 1, tasks: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PullState>;
    if (parsed && typeof parsed.tasks === "object" && parsed.tasks) {
      return { v: 1, tasks: parsed.tasks as PullState["tasks"] };
    }
  } catch { /* corrupt state resets cleanly */ }
  return { v: 1, tasks: {} };
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function normalizeCodexCloudTask(raw: unknown): CodexCloudTaskRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = strOrNull(record.id) ?? strOrNull(record.task_id) ?? strOrNull(record.taskId);
  if (!id || !isValidCodexCloudTaskId(id)) return null;
  const now = new Date().toISOString();
  const summaryObj = record.summary && typeof record.summary === "object" && !Array.isArray(record.summary)
    ? (record.summary as Record<string, unknown>)
    : null;
  const envObj = record.environment && typeof record.environment === "object" && !Array.isArray(record.environment)
    ? (record.environment as Record<string, unknown>)
    : null;
  return {
    id,
    title: strOrNull(record.title) ?? strOrNull(record.prompt) ?? strOrNull(record.name),
    status: (strOrNull(record.status) ?? strOrNull(record.state) ?? "unknown").toLowerCase(),
    url: strOrNull(record.url),
    environmentId: strOrNull(record.environment_id) ?? strOrNull(record.environmentId) ?? strOrNull(record.env_id) ?? strOrNull(envObj?.id),
    environmentLabel: strOrNull(record.environment_label) ?? strOrNull(record.environmentLabel) ?? strOrNull(record.environment_name) ?? strOrNull(envObj?.label) ?? strOrNull(envObj?.name),
    branch: strOrNull(record.branch) ?? strOrNull(record.git_branch),
    summary: strOrNull(record.summary) ?? strOrNull(summaryObj?.text) ?? strOrNull(record.assistant_summary),
    filesChanged: numOrNull(record.files_changed) ?? numOrNull(summaryObj?.files_changed) ?? numOrNull(record.filesChanged),
    linesAdded: numOrNull(record.lines_added) ?? numOrNull(summaryObj?.lines_added) ?? numOrNull(record.linesAdded),
    linesRemoved: numOrNull(record.lines_removed) ?? numOrNull(summaryObj?.lines_removed) ?? numOrNull(record.linesRemoved),
    createdAt: strOrNull(record.created_at) ?? strOrNull(record.createdAt) ?? strOrNull(record.updated_at) ?? strOrNull(record.updatedAt) ?? now,
    updatedAt: strOrNull(record.updated_at) ?? strOrNull(record.updatedAt) ?? strOrNull(record.last_update) ?? strOrNull(record.created_at) ?? now,
  };
}

function parseJsonFromOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error("Could not parse JSON output from codex cloud.");
  }
}

export function parseCodexCloudListOutput(stdout: string): CodexCloudTaskRecord[] {
  const parsed = parseJsonFromOutput(stdout) as { tasks?: unknown[]; data?: unknown[] } | unknown[] | null;
  const rows = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.tasks)
      ? parsed.tasks
      : Array.isArray(parsed?.data)
        ? parsed.data
        : [];
  const tasks: CodexCloudTaskRecord[] = [];
  for (const row of rows) {
    const normalized = normalizeCodexCloudTask(row);
    if (normalized) tasks.push(normalized);
  }
  return tasks;
}

export function parseCodexCloudExecOutput(stdout: string, stderr: string): { taskId: string | null; url: string | null } {
  const combined = `${stdout}\n${stderr}`;
  const urlMatch = combined.match(/https:\/\/chatgpt\.com\/codex\/tasks\/([a-z0-9._:-]+)/iu);
  if (urlMatch) {
    return { taskId: urlMatch[1]!, url: urlMatch[0]! };
  }
  const taskPrefix = combined.match(/\b(task_[a-z0-9_-]{4,})\b/iu);
  if (taskPrefix) {
    return { taskId: taskPrefix[1]!, url: null };
  }
  const labeled = combined.match(/\btask(?:\s+id)?[:=\s]+([a-z0-9._:-]{6,})\b/iu);
  if (labeled && isValidCodexCloudTaskId(labeled[1]!)) {
    return { taskId: labeled[1]!, url: null };
  }
  return { taskId: null, url: null };
}

export type ParsedCodexJsonlStream = {
  threadId: string | null;
  events: Array<Record<string, unknown>>;
  reply: string | null;
};

export function parseCodexCloudJsonlStream(stdout: string): ParsedCodexJsonlStream {
  let threadId: string | null = null;
  let reply: string | null = null;
  const events: Array<Record<string, unknown>> = [];
  for (const rawLine of stdout.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    events.push(parsed);
    if (parsed.type === "thread.started" && typeof parsed.thread_id === "string" && isValidCodexCloudTaskId(parsed.thread_id)) {
      threadId = parsed.thread_id.trim();
    }
    if (parsed.type === "item.completed" && parsed.item && typeof parsed.item === "object") {
      const item = parsed.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
        reply = item.text.trim();
      }
    }
  }
  return { threadId, events, reply };
}

export function isCodexCloudTaskTerminal(status: string): boolean {
  const lower = status.trim().toLowerCase();
  return lower === "ready" || lower === "completed" || lower === "done" || lower === "applied" || lower === "failed" || lower === "error" || lower === "cancelled" || lower === "idle";
}

export function findCodexCloudMirrorFiles(
  taskId: string,
  options: { mirrorRoot?: string; env?: NodeJS.ProcessEnv } = {},
): { label: string; eventsPath: string; metaPath: string; diffPath: string } | null {
  const clean = taskId.trim();
  if (!isValidCodexCloudTaskId(clean)) return null;
  const root = options.mirrorRoot?.trim() || resolveCodexCloudMirrorRoot(options.env);
  if (!root || !existsSync(root)) return null;
  let best: { label: string; eventsPath: string; metaPath: string; diffPath: string; mtimeMs: number } | null = null;
  let labels: string[];
  try { labels = readdirSync(root); } catch { return null; }
  for (const label of labels) {
    if (!isValidCodexCloudLabel(label)) continue;
    const eventsPath = join(root, label, `${clean}.jsonl`);
    try {
      const stat = statSync(eventsPath);
      if (!stat.isFile()) continue;
      if (!best || stat.mtimeMs > best.mtimeMs) {
        best = {
          label,
          eventsPath,
          metaPath: join(root, label, `${clean}.session.json`),
          diffPath: join(root, label, `${clean}.diff`),
          mtimeMs: stat.mtimeMs,
        };
      }
    } catch { /* ignore */ }
  }
  return best ? { label: best.label, eventsPath: best.eventsPath, metaPath: best.metaPath, diffPath: best.diffPath } : null;
}

export function readCodexCloudSessionMeta(metaPath: string): CodexCloudSessionMeta | null {
  try {
    if (!existsSync(metaPath)) return null;
    return JSON.parse(readFileSync(metaPath, "utf8")) as CodexCloudSessionMeta;
  } catch {
    return null;
  }
}

function appendJsonlEvent(path: string, event: Record<string, unknown>): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(event)}\n`, { mode: 0o600 });
}

function mirrorTaskToDisk(
  mirrorRoot: string,
  label: string,
  task: CodexCloudTaskRecord,
  options: {
    previous?: { status: string; updatedAt: string; hasDiff: boolean };
    diffText?: string | null;
    initialPrompt?: string;
    rawEvents?: Array<Record<string, unknown>>;
    origin?: "scout" | "external";
    model?: string | null;
    skipStatusEvent?: boolean;
  } = {},
): { appended: number; hasDiff: boolean } {
  const dir = join(mirrorRoot, label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const eventsPath = join(dir, `${task.id}.jsonl`);
  const metaPath = join(dir, `${task.id}.session.json`);
  const diffPath = join(dir, `${task.id}.diff`);

  const existingMeta = readCodexCloudSessionMeta(metaPath);
  const mergedMeta: CodexCloudSessionMeta = {
    id: task.id,
    title: task.title ?? existingMeta?.title ?? null,
    status: task.status,
    url: task.url ?? existingMeta?.url ?? null,
    environmentId: task.environmentId ?? existingMeta?.environmentId ?? null,
    environmentLabel: task.environmentLabel ?? existingMeta?.environmentLabel ?? null,
    branch: task.branch ?? existingMeta?.branch ?? null,
    ...(options.model?.trim() || existingMeta?.model ? { model: options.model?.trim() || existingMeta?.model || null } : {}),
    origin: existingMeta?.origin === "scout" ? "scout" : (options.origin ?? existingMeta?.origin ?? "external"),
    summary: task.summary ?? existingMeta?.summary ?? null,
    filesChanged: task.filesChanged ?? existingMeta?.filesChanged ?? null,
    linesAdded: task.linesAdded ?? existingMeta?.linesAdded ?? null,
    linesRemoved: task.linesRemoved ?? existingMeta?.linesRemoved ?? null,
    createdAt: existingMeta?.createdAt || task.createdAt,
    updatedAt: task.updatedAt,
  };
  writePrivateJson(metaPath, mergedMeta);

  let appended = 0;
  const isNewFile = !existsSync(eventsPath);
  if (isNewFile) {
    if (options.initialPrompt?.trim()) {
      appendJsonlEvent(eventsPath, {
        id: `${task.id}:prompt:${mergedMeta.createdAt}`,
        type: "user.message",
        created_at: mergedMeta.createdAt,
        text: options.initialPrompt.trim(),
      });
      appended += 1;
    } else if (mergedMeta.title) {
      appendJsonlEvent(eventsPath, {
        id: `${task.id}:title`,
        type: "user.message",
        created_at: mergedMeta.createdAt,
        text: mergedMeta.title,
      });
      appended += 1;
    }
  }

  if (options.rawEvents && options.rawEvents.length > 0) {
    const nowIso = task.updatedAt;
    for (let i = 0; i < options.rawEvents.length; i += 1) {
      const ev = options.rawEvents[i]!;
      appendJsonlEvent(eventsPath, {
        created_at: nowIso,
        ...ev,
      });
      appended += 1;
    }
  } else {
    const statusChanged = !options.previous || options.previous.status !== task.status || options.previous.updatedAt !== task.updatedAt;
    if (!options.skipStatusEvent && (isNewFile || statusChanged)) {
      appendJsonlEvent(eventsPath, {
        id: `${task.id}:status:${task.status}:${task.updatedAt}`,
        type: "task.status",
        created_at: task.updatedAt,
        status: task.status,
        ...(mergedMeta.summary ? { summary: mergedMeta.summary } : {}),
        ...(mergedMeta.filesChanged !== null ? { filesChanged: mergedMeta.filesChanged } : {}),
        ...(mergedMeta.linesAdded !== null ? { linesAdded: mergedMeta.linesAdded } : {}),
        ...(mergedMeta.linesRemoved !== null ? { linesRemoved: mergedMeta.linesRemoved } : {}),
        ...(mergedMeta.url ? { url: mergedMeta.url } : {}),
      });
      appended += 1;
    }
  }

  let hasDiff = options.previous?.hasDiff ?? existsSync(diffPath);
  if (typeof options.diffText === "string" && options.diffText.trim()) {
    const prevDiff = existsSync(diffPath) ? readFileSync(diffPath, "utf8") : "";
    if (prevDiff !== options.diffText) {
      writePrivateText(diffPath, options.diffText);
      appendJsonlEvent(eventsPath, {
        id: `${task.id}:diff:${task.updatedAt}`,
        type: "task.diff",
        created_at: task.updatedAt,
        bytes: Buffer.byteLength(options.diffText, "utf8"),
        diff: options.diffText,
      });
      appended += 1;
    }
    hasDiff = true;
  }

  return { appended, hasDiff };
}

export async function checkCodexCloudAuth(options: {
  home?: string;
  env?: NodeJS.ProcessEnv;
  execCommand?: CodexCloudExecFn;
} = {}): Promise<CodexCloudAuthStatus> {
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  const config = loadCodexCloudConfig(home);
  const execFn = options.execCommand ?? defaultExecCommand;
  const resolved = await resolveCodexCloudBin({ config, env, execCommand: execFn });
  const login = await execFn(resolved.bin, ["login", "status"], { env, timeoutMs: 8_000 });
  const text = `${login.stdout}\n${login.stderr}`.trim();
  const loggedIn = login.exitCode === 0 && /logged in/iu.test(text);
  if (!loggedIn) {
    return {
      loggedIn: false,
      authSummary: text || null,
      codexBin: resolved.bin,
      error: text || "Not logged in to Codex CLI. Run `codex login` first.",
    };
  }
  return { loggedIn: true, authSummary: login.stdout.trim() || "Logged in", codexBin: resolved.bin };
}

export async function listCodexCloudTasks(options: {
  envId?: string | null;
  limit?: number;
  home?: string;
  env?: NodeJS.ProcessEnv;
  execCommand?: CodexCloudExecFn;
} = {}): Promise<{ ok: true; tasks: CodexCloudTaskRecord[]; unsupported?: boolean } | { ok: false; error: string }> {
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  const config = loadCodexCloudConfig(home);
  const execFn = options.execCommand ?? defaultExecCommand;
  const resolved = await resolveCodexCloudBin({ config, env, execCommand: execFn });
  if (resolved.supportsExecCloud) {
    return { ok: true, tasks: [], unsupported: true };
  }
  const args = ["cloud", "list", "--json", "--limit", String(Math.max(1, Math.min(20, options.limit ?? 20)))];
  if (options.envId?.trim()) args.push("--env", options.envId.trim());
  const res = await execFn(resolved.bin, args, { env });
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `codex cloud list exited with ${res.exitCode}`;
    if (/unrecognized subcommand 'cloud'/iu.test(detail)) {
      return { ok: true, tasks: [], unsupported: true };
    }
    return { ok: false, error: detail };
  }
  try {
    return { ok: true, tasks: parseCodexCloudListOutput(res.stdout) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const codexCloudStartGuard = createCloudStartIdempotencyGuard<StartCodexCloudTaskResult>({
  shouldCache: (result) => result.ok,
});

export function resetCodexCloudStartIdempotencyCache(): void {
  codexCloudStartGuard.clear();
}

export async function startCodexCloudTask(input: {
  prompt: string;
  envId?: string | null;
  model?: string | null;
  effort?: string | null;
  branch?: string | null;
  attempts?: number;
  idempotencyKey?: string | null;
  requestId?: string | null;
  label?: string;
  home?: string;
  mirrorRoot?: string;
  env?: NodeJS.ProcessEnv;
  execCommand?: CodexCloudExecFn;
  timeoutMs?: number;
  signal?: AbortSignal;
  onSessionStarted?: (threadId: string) => Promise<void> | void;
  /** When true, resolve as soon as `thread.started` emits the thread ID and keep mirroring Turn 1 in the background. */
  returnOnThreadStarted?: boolean;
}): Promise<StartCodexCloudTaskResult> {
  const prompt = input.prompt.trim();
  if (!prompt) {
    return { ok: false, code: "empty_prompt", error: "A prompt is required to start a Codex Cloud session.", httpStatus: 400 };
  }
  const parsedKey = parseCloudStartIdempotencyKey({
    idempotencyKey: input.idempotencyKey,
    requestId: input.requestId,
  });
  if (!parsedKey.valid) {
    return {
      ok: false,
      code: "invalid_idempotency_key",
      error: "Invalid cloud start idempotency key.",
      httpStatus: 400,
    };
  }
  const env = input.env ?? process.env;
  const home = input.home ?? resolveHubHome(env);
  const config = loadCodexCloudConfig(home);
  const envId = input.envId?.trim() || config?.defaultEnvId?.trim() || env.OPENSCOUT_CODEX_CLOUD_ENV_ID?.trim() || null;
  const label = input.label?.trim() || config?.label || "openai";
  const mirrorRoot = input.mirrorRoot?.trim() || resolveCodexCloudMirrorRoot(env);
  const model = input.model?.trim() || null;
  const effort = input.effort?.trim() || null;
  const branch = input.branch?.trim() || null;
  const attempts =
    typeof input.attempts === "number" && input.attempts >= 1 && input.attempts <= 4
      ? Math.floor(input.attempts)
      : null;

  const fingerprint = canonicalCloudStartFingerprint({
    prompt,
    envId,
    model,
    effort,
    branch,
    attempts,
    label,
  });

  const guarded = await codexCloudStartGuard.run({
    scope: `${home}\0${mirrorRoot}`,
    key: parsedKey.key,
    fingerprint,
    execute: async (): Promise<StartCodexCloudTaskResult> => {
      const execFn = input.execCommand ?? defaultExecCommand;
      const resolved = await resolveCodexCloudBin({ config, env, execCommand: execFn });

      // Preferred path: Codex CLI 0.180+ `codex exec --cloud --skip-git-repo-check --json`
      if (resolved.supportsExecCloud) {
        const args = ["exec", "--cloud", "--skip-git-repo-check", "--json"];
        if (envId) args.push("--env", envId);
        if (model) args.push("-m", model);
        if (effort) args.push("--effort", effort);
        args.push(prompt);

        const title = prompt.replace(/\s+/gu, " ").trim().slice(0, 72);
        const startedAt = new Date().toISOString();

        let noticedThreadId: string | null = null;
        let resolveEarly: ((result: StartCodexCloudTaskResult) => void) | null = null;
        let earlyResult: StartCodexCloudTaskResult | null = null;
        let earlyResolved = false;

        const finalizeExec = async (res: CodexCloudExecResult): Promise<StartCodexCloudTaskResult> => {
          if (input.signal?.aborted || res.exitCode === 130) {
            if (noticedThreadId) {
              mirrorTaskToDisk(mirrorRoot, label, {
                id: noticedThreadId, title, status: "cancelled", url: null, environmentId: envId,
                environmentLabel: envId || "Codex Cloud", branch, summary: "Codex Cloud turn was cancelled.",
                filesChanged: null, linesAdded: null, linesRemoved: null, createdAt: startedAt, updatedAt: new Date().toISOString(),
              }, { origin: "scout", model });
            }
            return { ok: false, code: "aborted", error: "Codex Cloud turn was cancelled.", httpStatus: 499 };
          }
          if (res.exitCode !== 0) {
            const detail = res.stderr.trim() || res.stdout.trim() || `codex exec --cloud exited with ${res.exitCode}`;
            const authFail = /not logged in|unauthorized|authentication|login/iu.test(detail);
            if (noticedThreadId) {
              mirrorTaskToDisk(mirrorRoot, label, {
                id: noticedThreadId, title, status: "failed", url: null, environmentId: envId,
                environmentLabel: envId || "Codex Cloud", branch, summary: detail,
                filesChanged: null, linesAdded: null, linesRemoved: null, createdAt: startedAt, updatedAt: new Date().toISOString(),
              }, { origin: "scout", model });
            }
            return { ok: false, code: authFail ? "auth_failed" : "exec_failed", error: detail, httpStatus: authFail ? 401 : 502 };
          }
          const parsed = parseCodexCloudJsonlStream(res.stdout);
          const threadId = parsed.threadId ?? noticedThreadId;
          if (!threadId) {
            return {
              ok: false,
              code: "missing_thread_id",
              error: `Codex Cloud exec finished without a thread_id: ${(res.stdout || res.stderr).trim().slice(0, 200)}`,
              httpStatus: 502,
            };
          }
          if (!noticedThreadId && input.onSessionStarted) {
            await input.onSessionStarted(threadId);
          }
          const now = new Date().toISOString();
          mirrorTaskToDisk(
            mirrorRoot,
            label,
            {
              id: threadId,
              title,
              status: "idle",
              url: null,
              environmentId: envId,
              environmentLabel: envId || "Codex Cloud",
              branch,
              summary: parsed.reply,
              filesChanged: null,
              linesAdded: null,
              linesRemoved: null,
              createdAt: startedAt,
              updatedAt: now,
            },
            { initialPrompt: prompt, rawEvents: parsed.events, origin: "scout", model },
          );
          return { ok: true, taskId: threadId, title, envId, branch, url: null, label, reply: parsed.reply };
        };

        const execPromise = execFn(resolved.bin, args, {
          env,
          timeoutMs: input.timeoutMs ?? CLOUD_TURN_TIMEOUT_MS,
          signal: input.signal,
          onStdoutLine: (input.onSessionStarted || input.returnOnThreadStarted)
            ? (line) => {
                if (noticedThreadId || !line.startsWith("{")) return;
                try {
                  const ev = JSON.parse(line) as Record<string, unknown>;
                  if (ev.type === "thread.started" && typeof ev.thread_id === "string" && isValidCodexCloudTaskId(ev.thread_id)) {
                    noticedThreadId = ev.thread_id.trim();
                    void input.onSessionStarted?.(noticedThreadId);
                    if (input.returnOnThreadStarted && !earlyResolved) {
                      earlyResolved = true;
                      mirrorTaskToDisk(
                        mirrorRoot,
                        label,
                        {
                          id: noticedThreadId,
                          title,
                          status: "running",
                          url: null,
                          environmentId: envId,
                          environmentLabel: envId || "Codex Cloud",
                          branch,
                          summary: null,
                          filesChanged: null,
                          linesAdded: null,
                          linesRemoved: null,
                          createdAt: startedAt,
                          updatedAt: new Date().toISOString(),
                        },
                        { initialPrompt: prompt, origin: "scout", model, skipStatusEvent: true },
                      );
                      earlyResult = {
                        ok: true,
                        taskId: noticedThreadId,
                        title,
                        envId,
                        branch,
                        url: null,
                        label,
                        reply: null,
                      };
                      resolveEarly?.(earlyResult);
                    }
                  }
                } catch { /* ignore */ }
              }
            : undefined,
        });

        if (input.returnOnThreadStarted) {
          return new Promise<StartCodexCloudTaskResult>((resolve) => {
            if (earlyResult) {
              resolve(earlyResult);
            } else {
              resolveEarly = resolve;
            }
            void execPromise
              .then((res) => finalizeExec(res))
              .then((finalResult) => {
                if (!earlyResolved) {
                  earlyResolved = true;
                  resolve(finalResult);
                }
              })
              .catch((error) => {
                const detail = error instanceof Error ? error.message : String(error);
                if (noticedThreadId) {
                  mirrorTaskToDisk(mirrorRoot, label, {
                    id: noticedThreadId, title, status: "failed", url: null, environmentId: envId,
                    environmentLabel: envId || "Codex Cloud", branch, summary: detail,
                    filesChanged: null, linesAdded: null, linesRemoved: null, createdAt: startedAt, updatedAt: new Date().toISOString(),
                  }, { origin: "scout", model });
                }
                if (!earlyResolved) {
                  earlyResolved = true;
                  resolve({ ok: false, code: "exec_failed", error: detail, httpStatus: 502 });
                }
              });
          });
        }

        const res = await execPromise;
        return finalizeExec(res);
      }

      // Legacy path: Codex CLI 0.162 `codex cloud exec --env <envId>`
      if (!envId) {
        return {
          ok: false,
          code: "missing_env_id",
          error: "A Codex Cloud environment ID is required on Codex CLI < 0.180 (upgrade `@openai/codex` or pass --env).",
          httpStatus: 400,
        };
      }
      const args = ["cloud", "exec", "--env", envId];
      if (branch) args.push("--branch", branch);
      if (attempts !== null) {
        args.push("--attempts", String(attempts));
      }
      args.push(prompt);

      const res = await execFn(resolved.bin, args, { env, timeoutMs: 45_000 });
      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `codex cloud exec exited with ${res.exitCode}`;
        const authFail = /not logged in|unauthorized|authentication|login/iu.test(detail);
        return { ok: false, code: authFail ? "auth_failed" : "exec_failed", error: detail, httpStatus: authFail ? 401 : 502 };
      }

      let { taskId, url } = parseCodexCloudExecOutput(res.stdout, res.stderr);
      if (!taskId) {
        const listed = await listCodexCloudTasks({ envId, limit: 5, home, env, execCommand: execFn });
        if (listed.ok && listed.tasks.length > 0) {
          taskId = listed.tasks[0]!.id;
          url = url ?? listed.tasks[0]!.url;
        }
      }
      if (!taskId) {
        return {
          ok: false,
          code: "missing_task_id",
          error: `Codex Cloud task submitted, but no task ID was found in CLI output: ${(res.stdout || res.stderr).trim().slice(0, 200)}`,
          httpStatus: 502,
        };
      }

      const now = new Date().toISOString();
      const title = prompt.replace(/\s+/gu, " ").trim().slice(0, 72);
      mirrorTaskToDisk(
        mirrorRoot,
        label,
        {
          id: taskId,
          title,
          status: "in_progress",
          url,
          environmentId: envId,
          environmentLabel: null,
          branch,
          summary: null,
          filesChanged: null,
          linesAdded: null,
          linesRemoved: null,
          createdAt: now,
          updatedAt: now,
        },
        { initialPrompt: prompt, origin: "scout", model },
      );

      return { ok: true, taskId, title, envId, branch, url, label, reply: null };
    },
  });

  if (guarded.status === "conflict") {
    return {
      ok: false,
      code: "idempotency_key_conflict",
      error: "Idempotency key was already used for a different cloud start request.",
      httpStatus: 409,
    };
  }
  if (guarded.status === "deduplicated" && guarded.result.ok) {
    // The first caller owns the CLI stream; a deduplicated caller still needs the session ID.
    await input.onSessionStarted?.(guarded.result.taskId);
  }
  return guarded.result;
}

export type AttachCodexCloudSessionResult =
  | {
      ok: true;
      sessionId: string;
      sessionRef: string;
      label: string;
      origin: "scout" | "external";
      alreadyAttached: boolean;
    }
  | {
      ok: false;
      code: string;
      error: string;
      httpStatus: number;
    };

const CODEX_CLOUD_ATTACH_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CODEX_CLOUD_ATTACH_TASK_PATTERN = /^task_[a-z0-9_-]{6,120}$/iu;

export function normalizeCodexCloudRefInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/u.test(trimmed)) return null;
  const urlMatch = trimmed.match(/^https?:\/\/chatgpt\.com\/codex\/tasks\/([a-z0-9._:-]+)(?:\/?(?:[?#].*)?)?$/iu);
  const candidate = (urlMatch ? urlMatch[1]! : trimmed)
    .replace(/^session:codex-cloud:/iu, "")
    .replace(/^codex-cloud:/iu, "")
    .trim();
  if (!CODEX_CLOUD_ATTACH_UUID_PATTERN.test(candidate) && !CODEX_CLOUD_ATTACH_TASK_PATTERN.test(candidate)) {
    return null;
  }
  return isValidCodexCloudTaskId(candidate) ? candidate : null;
}

/**
 * Attach an externally-initiated Codex Cloud thread (e.g. started in ChatGPT web
 * or Codex iOS) into the local Hub mirror so it can be observed and steered via
 * `codex exec resume --cloud <id>`. Always marks newly attached threads `origin: "external"`.
 */
export function attachCodexCloudSession(
  rawRef: string,
  options: {
    title?: string | null;
    label?: string;
    home?: string;
    mirrorRoot?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): AttachCodexCloudSessionResult {
  const cleanId = normalizeCodexCloudRefInput(rawRef);
  if (!cleanId) {
    return {
      ok: false,
      code: "invalid_session",
      error: "Enter a valid Codex Cloud thread ID (UUID or task_...) or ChatGPT Codex task URL.",
      httpStatus: 400,
    };
  }
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  const mirrorRoot = options.mirrorRoot?.trim() || resolveCodexCloudMirrorRoot(env);
  const existing = findCodexCloudMirrorFiles(cleanId, { mirrorRoot, env });
  if (existing) {
    const existingMeta = readCodexCloudSessionMeta(existing.metaPath);
    return {
      ok: true,
      sessionId: cleanId,
      sessionRef: `session:codex-cloud:${cleanId}`,
      label: existing.label,
      origin: existingMeta?.origin === "scout" ? "scout" : "external",
      alreadyAttached: true,
    };
  }
  const config = loadCodexCloudConfig(home);
  const label = options.label?.trim() || config?.label || "openai";
  if (!isValidCodexCloudLabel(label)) {
    return {
      ok: false,
      code: "invalid_label",
      error: "Invalid Codex Cloud label.",
      httpStatus: 400,
    };
  }
  const dir = join(mirrorRoot, label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  const title = options.title?.trim() || `Codex Cloud ${cleanId.slice(0, 8)}`;
  const meta: CodexCloudSessionMeta = {
    id: cleanId,
    title,
    status: "idle",
    url: null,
    environmentId: config?.defaultEnvId ?? null,
    environmentLabel: "Codex Cloud",
    branch: null,
    origin: "external",
    summary: null,
    filesChanged: null,
    linesAdded: null,
    linesRemoved: null,
    createdAt: now,
    updatedAt: now,
  };
  writePrivateJson(join(dir, `${cleanId}.session.json`), meta);
  appendJsonlEvent(join(dir, `${cleanId}.jsonl`), {
    id: `${cleanId}:attached:${now}`,
    type: "task.status",
    created_at: now,
    status: "idle",
    summary: "Attached external Codex Cloud thread. Send a message below to resume and steer it.",
  });
  return {
    ok: true,
    sessionId: cleanId,
    sessionRef: `session:codex-cloud:${cleanId}`,
    label,
    origin: "external",
    alreadyAttached: false,
  };
}

/**
 * Send a live follow-up turn to an existing Codex Cloud thread via
 * `codex exec resume --cloud <threadId> --skip-git-repo-check --json <prompt>`
 * and mirror the resulting JSONL events immediately into the local Hub mirror.
 */
export async function steerCodexCloudSession(
  sessionId: string,
  prompt: string,
  options: {
    home?: string;
    mirrorRoot?: string;
    env?: NodeJS.ProcessEnv;
    execCommand?: CodexCloudExecFn;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<SteerCodexCloudResult> {
  const cleanId = sessionId.trim();
  const cleanPrompt = prompt.trim();
  if (!isValidCodexCloudTaskId(cleanId)) {
    return { ok: false, code: "invalid_session", error: "Invalid Codex Cloud session id.", httpStatus: 400 };
  }
  if (!cleanPrompt) {
    return { ok: false, code: "empty_prompt", error: "Prompt is required.", httpStatus: 400 };
  }
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  const config = loadCodexCloudConfig(home);
  const execFn = options.execCommand ?? defaultExecCommand;
  const resolved = await resolveCodexCloudBin({ config, env, execCommand: execFn });
  if (!resolved.supportsExecCloud) {
    return {
      ok: false,
      code: "codex_cli_upgrade_required",
      error: "Codex Cloud follow-up steering requires `@openai/codex` >= 0.180.0 (`codex exec resume --cloud`).",
      httpStatus: 501,
    };
  }

  const mirrorRoot = options.mirrorRoot?.trim() || resolveCodexCloudMirrorRoot(env);
  const existing = findCodexCloudMirrorFiles(cleanId, { mirrorRoot, env });
  const label = existing?.label ?? config?.label ?? "openai";
  const dir = join(mirrorRoot, label);
  const eventsPath = existing?.eventsPath ?? join(dir, `${cleanId}.jsonl`);
  const metaPath = existing?.metaPath ?? join(dir, `${cleanId}.session.json`);
  const existingMeta = readCodexCloudSessionMeta(metaPath);

  const startedIso = new Date().toISOString();
  appendJsonlEvent(eventsPath, {
    id: `${cleanId}:prompt:${startedIso}`,
    type: "user.message",
    created_at: startedIso,
    text: cleanPrompt,
  });
  writePrivateJson(metaPath, {
    id: cleanId,
    title: existingMeta?.title ?? cleanPrompt.slice(0, 72),
    status: "running",
    url: existingMeta?.url ?? null,
    environmentId: existingMeta?.environmentId ?? null,
    environmentLabel: existingMeta?.environmentLabel ?? "Codex Cloud",
    branch: existingMeta?.branch ?? null,
    ...(existingMeta?.model ? { model: existingMeta.model } : {}),
    ...(existingMeta?.origin ? { origin: existingMeta.origin } : {}),
    summary: existingMeta?.summary ?? null,
    filesChanged: existingMeta?.filesChanged ?? null,
    linesAdded: existingMeta?.linesAdded ?? null,
    linesRemoved: existingMeta?.linesRemoved ?? null,
    createdAt: existingMeta?.createdAt ?? startedIso,
    updatedAt: startedIso,
  });

  const res = await execFn(
    resolved.bin,
    ["exec", "resume", "--cloud", cleanId, "--skip-git-repo-check", "--json", cleanPrompt],
    { env, timeoutMs: options.timeoutMs ?? CLOUD_TURN_TIMEOUT_MS, signal: options.signal },
  );
  const finishedIso = new Date().toISOString();
  if (options.signal?.aborted || res.exitCode === 130) {
    writePrivateJson(metaPath, {
      ...(readCodexCloudSessionMeta(metaPath) ?? { id: cleanId, title: cleanPrompt.slice(0, 72), url: null, environmentId: null, environmentLabel: "Codex Cloud", branch: null, summary: null, filesChanged: null, linesAdded: null, linesRemoved: null, createdAt: startedIso }),
      status: "idle",
      updatedAt: finishedIso,
    });
    return { ok: false, code: "aborted", error: "Codex Cloud turn was cancelled.", httpStatus: 499 };
  }
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `codex exec resume --cloud exited with ${res.exitCode}`;
    writePrivateJson(metaPath, {
      ...(readCodexCloudSessionMeta(metaPath) ?? { id: cleanId, title: cleanPrompt.slice(0, 72), url: null, environmentId: null, environmentLabel: "Codex Cloud", branch: null, summary: null, filesChanged: null, linesAdded: null, linesRemoved: null, createdAt: startedIso }),
      status: "idle",
      updatedAt: finishedIso,
    });
    return { ok: false, code: "steer_failed", error: detail, httpStatus: 502 };
  }

  const parsed = parseCodexCloudJsonlStream(res.stdout);
  for (const ev of parsed.events) {
    if (ev.type === "thread.started") continue;
    appendJsonlEvent(eventsPath, { created_at: finishedIso, ...ev });
  }
  const latestMeta = readCodexCloudSessionMeta(metaPath);
  writePrivateJson(metaPath, {
    id: cleanId,
    title: latestMeta?.title ?? cleanPrompt.slice(0, 72),
    status: "idle",
    url: latestMeta?.url ?? null,
    environmentId: latestMeta?.environmentId ?? null,
    environmentLabel: latestMeta?.environmentLabel ?? "Codex Cloud",
    branch: latestMeta?.branch ?? null,
    ...(latestMeta?.model ? { model: latestMeta.model } : {}),
    ...(latestMeta?.origin ? { origin: latestMeta.origin } : {}),
    summary: parsed.reply ?? latestMeta?.summary ?? null,
    filesChanged: latestMeta?.filesChanged ?? null,
    linesAdded: latestMeta?.linesAdded ?? null,
    linesRemoved: latestMeta?.linesRemoved ?? null,
    createdAt: latestMeta?.createdAt ?? startedIso,
    updatedAt: finishedIso,
  });

  return { ok: true, sessionId: cleanId, reply: parsed.reply };
}

export async function readCodexCloudDiff(
  taskId: string,
  options: {
    attempt?: number;
    refresh?: boolean;
    home?: string;
    mirrorRoot?: string;
    env?: NodeJS.ProcessEnv;
    execCommand?: CodexCloudExecFn;
  } = {},
): Promise<CodexCloudDiffResult> {
  if (!isValidCodexCloudTaskId(taskId)) {
    return { ok: false, code: "invalid_task_id", error: "Invalid Codex Cloud task id.", httpStatus: 400 };
  }
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  const mirror = findCodexCloudMirrorFiles(taskId, { mirrorRoot: options.mirrorRoot, env });
  if (!options.refresh && mirror && existsSync(mirror.diffPath)) {
    return { ok: true, taskId, diff: readFileSync(mirror.diffPath, "utf8"), cached: true };
  }
  const config = loadCodexCloudConfig(home);
  const execFn = options.execCommand ?? defaultExecCommand;
  const resolved = await resolveCodexCloudBin({ config, env, execCommand: execFn });
  if (resolved.supportsExecCloud) {
    return { ok: true, taskId, diff: "", cached: true };
  }
  const args = ["cloud", "diff", taskId];
  if (typeof options.attempt === "number" && options.attempt >= 1) {
    args.push("--attempt", String(Math.floor(options.attempt)));
  }
  const res = await execFn(resolved.bin, args, { env });
  if (res.exitCode !== 0) {
    return {
      ok: false,
      code: "diff_failed",
      error: res.stderr.trim() || res.stdout.trim() || `codex cloud diff exited with ${res.exitCode}`,
      httpStatus: 502,
    };
  }
  if (mirror && res.stdout.trim()) {
    writePrivateText(mirror.diffPath, res.stdout);
  }
  return { ok: true, taskId, diff: res.stdout, cached: false };
}

export async function applyCodexCloudTask(
  taskId: string,
  options: {
    cwd?: string;
    attempt?: number;
    home?: string;
    env?: NodeJS.ProcessEnv;
    execCommand?: CodexCloudExecFn;
  } = {},
): Promise<CodexCloudApplyResult> {
  if (!isValidCodexCloudTaskId(taskId)) {
    return { ok: false, code: "invalid_task_id", error: "Invalid Codex Cloud task id.", httpStatus: 400 };
  }
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  const config = loadCodexCloudConfig(home);
  const execFn = options.execCommand ?? defaultExecCommand;
  const resolved = await resolveCodexCloudBin({ config, env, execCommand: execFn });
  const args = ["cloud", "apply", taskId];
  if (typeof options.attempt === "number" && options.attempt >= 1) {
    args.push("--attempt", String(Math.floor(options.attempt)));
  }
  const res = await execFn(resolved.bin, args, { cwd: options.cwd, env, timeoutMs: 45_000 });
  if (res.exitCode !== 0) {
    return {
      ok: false,
      code: "apply_failed",
      error: res.stderr.trim() || res.stdout.trim() || `codex cloud apply exited with ${res.exitCode}`,
      httpStatus: 502,
    };
  }
  return { ok: true, taskId, output: res.stdout.trim() || res.stderr.trim() || "Applied diff cleanly." };
}

export async function refreshCodexCloudTask(
  taskId: string,
  options: {
    home?: string;
    mirrorRoot?: string;
    env?: NodeJS.ProcessEnv;
    execCommand?: CodexCloudExecFn;
  } = {},
): Promise<{ ok: boolean; status?: string; appended?: number; error?: string }> {
  if (!isValidCodexCloudTaskId(taskId)) {
    return { ok: false, error: "Invalid Codex Cloud task id." };
  }
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  const config = loadCodexCloudConfig(home);
  const label = config?.label ?? "openai";
  const mirrorRoot = options.mirrorRoot?.trim() || resolveCodexCloudMirrorRoot(env);
  const listed = await listCodexCloudTasks({ home, env, execCommand: options.execCommand });
  if (!listed.ok) return { ok: false, error: listed.error };
  if (listed.unsupported) return { ok: true, status: "idle", appended: 0 };
  const match = listed.tasks.find((task) => task.id === taskId);
  if (!match) return { ok: false, error: `Codex Cloud task ${taskId} was not found.` };
  let diffText: string | null = null;
  if (isCodexCloudTaskTerminal(match.status) && match.status !== "failed" && match.status !== "error") {
    const diff = await readCodexCloudDiff(taskId, { refresh: true, home, mirrorRoot, env, execCommand: options.execCommand });
    if (diff.ok && diff.diff.trim()) diffText = diff.diff;
  }
  const { appended } = mirrorTaskToDisk(mirrorRoot, label, match, { diffText });
  return { ok: true, status: match.status, appended };
}

export class CodexCloudPuller {
  private readonly home: string;
  private readonly mirrorRoot: string;
  private readonly pollMs: number;
  private readonly log: (message: string) => void;
  private readonly execCommand: CodexCloudExecFn;
  private readonly env: NodeJS.ProcessEnv;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<CodexCloudPullSummary> | null = null;

  constructor(options: {
    home?: string;
    mirrorRoot?: string;
    pollMs?: number;
    log?: (message: string) => void;
    execCommand?: CodexCloudExecFn;
    env?: NodeJS.ProcessEnv;
  } = {}) {
    this.env = options.env ?? process.env;
    this.home = options.home ?? resolveHubHome(this.env);
    this.mirrorRoot = options.mirrorRoot ?? resolveCodexCloudMirrorRoot(this.env);
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.log = options.log ?? (() => {});
    this.execCommand = options.execCommand ?? defaultExecCommand;
  }

  start(): void {
    if (this.timer) return;
    const tick = () => {
      void this.pullOnce().catch((error) => {
        this.log(`[codex-cloud] pull failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    };
    tick();
    this.timer = setInterval(tick, this.pollMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight.catch(() => {});
    }
  }

  private acquireLock(): boolean {
    const lock = join(this.home, LOCK_DIR);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    try {
      mkdirSync(lock, { mode: 0o700 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      try {
        const stat = statSync(lock);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          rmSync(lock, { recursive: true, force: true });
          mkdirSync(lock, { mode: 0o700 });
          return true;
        }
      } catch { /* ignore */ }
      return false;
    }
  }

  private releaseLock(): void {
    rmSync(join(this.home, LOCK_DIR), { recursive: true, force: true });
  }

  async pullOnce(): Promise<CodexCloudPullSummary> {
    if (this.inFlight) return this.inFlight;
    const run = this.doPullOnce();
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async doPullOnce(): Promise<CodexCloudPullSummary> {
    const at = new Date().toISOString();
    const config = loadCodexCloudConfig(this.home);
    if (!config) {
      return { at, listed: 0, changed: 0, appended: 0, tasks: [], notes: ["not connected"] };
    }
    if (!this.acquireLock()) {
      return { at, listed: 0, changed: 0, appended: 0, tasks: [], notes: ["another pull is running"] };
    }
    try {
      const listed = await listCodexCloudTasks({
        home: this.home,
        env: this.env,
        execCommand: this.execCommand,
      });
      if (!listed.ok) {
        const summary: CodexCloudPullSummary = {
          at,
          listed: 0,
          changed: 0,
          appended: 0,
          tasks: [],
          notes: [],
          error: listed.error,
        };
        writePrivateJson(join(this.home, STATUS_FILE), summary);
        return summary;
      }
      if (listed.unsupported) {
        const summary: CodexCloudPullSummary = {
          at,
          listed: 0,
          changed: 0,
          appended: 0,
          tasks: [],
          notes: ["codex 0.180+ streams --cloud threads directly"],
        };
        writePrivateJson(join(this.home, STATUS_FILE), summary);
        return summary;
      }

      const state = loadPullState(this.home);
      let changed = 0;
      let appended = 0;
      const updatedIds: string[] = [];

      for (const task of listed.tasks) {
        const prev = state.tasks[task.id];
        let diffText: string | null = null;
        if (
          isCodexCloudTaskTerminal(task.status)
          && task.status !== "failed"
          && task.status !== "error"
          && (!prev?.hasDiff || prev.updatedAt !== task.updatedAt)
        ) {
          const diff = await readCodexCloudDiff(task.id, {
            refresh: true,
            home: this.home,
            mirrorRoot: this.mirrorRoot,
            env: this.env,
            execCommand: this.execCommand,
          });
          if (diff.ok && diff.diff.trim()) diffText = diff.diff;
        }
        const mirrored = mirrorTaskToDisk(this.mirrorRoot, config.label, task, {
          previous: prev,
          diffText,
        });
        if (mirrored.appended > 0) {
          changed += 1;
          appended += mirrored.appended;
          updatedIds.push(task.id);
        }
        state.tasks[task.id] = {
          status: task.status,
          updatedAt: task.updatedAt,
          hasDiff: mirrored.hasDiff,
        };
      }

      writePrivateJson(join(this.home, STATE_FILE), state);
      const summary: CodexCloudPullSummary = {
        at,
        listed: listed.tasks.length,
        changed,
        appended,
        tasks: updatedIds,
        notes: [],
      };
      writePrivateJson(join(this.home, STATUS_FILE), summary);
      return summary;
    } finally {
      this.releaseLock();
    }
  }
}
