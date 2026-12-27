/**
 * Scout Hub connector for OpenAI Codex Cloud.
 *
 * Uses the local `codex cloud` CLI (backed by the user's ChatGPT login —
 * Scout never reads or stores raw ChatGPT credentials) to list, dispatch,
 * mirror, diff, and apply Codex Cloud tasks.
 *
 * Under <OPENSCOUT_HOME>/hub:
 *   codex-cloud.json         label and optional default environment id (0600)
 *   codex-cloud.state.json   per-task sync watermark (0600)
 *   codex-cloud.status.json  what the last pull pass did
 *   codex-cloud/<label>/<taskId>.jsonl         normalized session events
 *   codex-cloud/<label>/<taskId>.session.json  title, status, env, diff stats
 *   codex-cloud/<label>/<taskId>.diff          cached unified diff when ready
 */

import { execFile } from "node:child_process";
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
import { basename, join } from "node:path";
import { promisify } from "node:util";

import {
  resolveCodexCloudMirrorRoot,
  resolveHubHome,
  type CodexCloudSessionMeta,
} from "./state.js";

const execFileAsync = promisify(execFile);

const CONFIG_FILE = "codex-cloud.json";
const STATE_FILE = "codex-cloud.state.json";
const STATUS_FILE = "codex-cloud.status.json";
const LOCK_DIR = "codex-cloud.lock";
const LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const TASK_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{1,127}$/iu;
const LOCK_STALE_MS = 5 * 60_000;
const DEFAULT_POLL_MS = 15_000;
const CLI_TIMEOUT_MS = 30_000;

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
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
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
  error?: string;
};

export type StartCodexCloudTaskResult =
  | {
      ok: true;
      taskId: string;
      title: string;
      envId: string;
      branch: string | null;
      url: string | null;
      label: string;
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
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<CodexCloudExecResult> {
  return execFileAsync(bin, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    timeout: options.timeoutMs ?? CLI_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  })
    .then(({ stdout, stderr }) => ({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: 0 }))
    .catch((error: unknown) => {
      const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string };
      return {
        stdout: String(err.stdout ?? ""),
        stderr: String(err.stderr ?? err.message ?? ""),
        exitCode: typeof err.code === "number" ? err.code : 1,
      };
    });
}

function resolveCodexBin(config?: CodexCloudConfig | null, env: NodeJS.ProcessEnv = process.env): string {
  return config?.codexBin?.trim() || env.OPENSCOUT_CODEX_BIN?.trim() || "codex";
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

export function isCodexCloudTaskTerminal(status: string): boolean {
  const lower = status.trim().toLowerCase();
  return lower === "ready" || lower === "completed" || lower === "done" || lower === "applied" || lower === "failed" || lower === "error" || lower === "cancelled";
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
  options: { previous?: { status: string; updatedAt: string; hasDiff: boolean }; diffText?: string | null; initialPrompt?: string } = {},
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
        id: `${task.id}:prompt`,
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

  const statusChanged = !options.previous || options.previous.status !== task.status || options.previous.updatedAt !== task.updatedAt;
  if (isNewFile || statusChanged) {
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
  const bin = resolveCodexBin(config, env);
  const execFn = options.execCommand ?? defaultExecCommand;
  const login = await execFn(bin, ["login", "status"], { env, timeoutMs: 8_000 });
  const text = `${login.stdout}\n${login.stderr}`.trim();
  const loggedIn = login.exitCode === 0 && /logged in/iu.test(text);
  if (!loggedIn) {
    return {
      loggedIn: false,
      authSummary: text || null,
      error: text || "Not logged in to Codex CLI. Run `codex login` first.",
    };
  }
  return { loggedIn: true, authSummary: login.stdout.trim() || "Logged in" };
}

export async function listCodexCloudTasks(options: {
  envId?: string | null;
  limit?: number;
  home?: string;
  env?: NodeJS.ProcessEnv;
  execCommand?: CodexCloudExecFn;
} = {}): Promise<{ ok: true; tasks: CodexCloudTaskRecord[] } | { ok: false; error: string }> {
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  const config = loadCodexCloudConfig(home);
  const bin = resolveCodexBin(config, env);
  const execFn = options.execCommand ?? defaultExecCommand;
  const args = ["cloud", "list", "--json", "--limit", String(Math.max(1, Math.min(20, options.limit ?? 20)))];
  if (options.envId?.trim()) args.push("--env", options.envId.trim());
  const res = await execFn(bin, args, { env });
  if (res.exitCode !== 0) {
    return { ok: false, error: res.stderr.trim() || res.stdout.trim() || `codex cloud list exited with ${res.exitCode}` };
  }
  try {
    return { ok: true, tasks: parseCodexCloudListOutput(res.stdout) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function startCodexCloudTask(input: {
  prompt: string;
  envId?: string | null;
  branch?: string | null;
  attempts?: number;
  label?: string;
  home?: string;
  mirrorRoot?: string;
  env?: NodeJS.ProcessEnv;
  execCommand?: CodexCloudExecFn;
}): Promise<StartCodexCloudTaskResult> {
  const prompt = input.prompt.trim();
  if (!prompt) {
    return { ok: false, code: "empty_prompt", error: "A prompt is required to start a Codex Cloud task.", httpStatus: 400 };
  }
  const env = input.env ?? process.env;
  const home = input.home ?? resolveHubHome(env);
  const config = loadCodexCloudConfig(home);
  const envId = input.envId?.trim() || config?.defaultEnvId?.trim() || env.OPENSCOUT_CODEX_CLOUD_ENV_ID?.trim() || "";
  if (!envId) {
    return {
      ok: false,
      code: "missing_env_id",
      error: "A Codex Cloud environment ID is required (enter an env ID or run `scout hub connect codex-cloud --env <ENV_ID>`).",
      httpStatus: 400,
    };
  }
  const label = input.label?.trim() || config?.label || "openai";
  const bin = resolveCodexBin(config, env);
  const execFn = input.execCommand ?? defaultExecCommand;
  const args = ["cloud", "exec", "--env", envId];
  const branch = input.branch?.trim() || null;
  if (branch) args.push("--branch", branch);
  if (typeof input.attempts === "number" && input.attempts >= 1 && input.attempts <= 4) {
    args.push("--attempts", String(Math.floor(input.attempts)));
  }
  args.push(prompt);

  const res = await execFn(bin, args, { env, timeoutMs: 45_000 });
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `codex cloud exec exited with ${res.exitCode}`;
    const authFail = /not logged in|unauthorized|authentication|login/iu.test(detail);
    return { ok: false, code: authFail ? "auth_failed" : "exec_failed", error: detail, httpStatus: authFail ? 401 : 502 };
  }

  let { taskId, url } = parseCodexCloudExecOutput(res.stdout, res.stderr);
  if (!taskId) {
    // Fallback: check the newest task returned by `codex cloud list --json` for this env.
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
  const mirrorRoot = input.mirrorRoot?.trim() || resolveCodexCloudMirrorRoot(env);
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
    { initialPrompt: prompt },
  );

  return { ok: true, taskId, title, envId, branch, url, label };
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
  const bin = resolveCodexBin(config, env);
  const execFn = options.execCommand ?? defaultExecCommand;
  const args = ["cloud", "diff", taskId];
  if (typeof options.attempt === "number" && options.attempt >= 1) {
    args.push("--attempt", String(Math.floor(options.attempt)));
  }
  const res = await execFn(bin, args, { env });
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
  const bin = resolveCodexBin(config, env);
  const execFn = options.execCommand ?? defaultExecCommand;
  const args = ["cloud", "apply", taskId];
  if (typeof options.attempt === "number" && options.attempt >= 1) {
    args.push("--attempt", String(Math.floor(options.attempt)));
  }
  const res = await execFn(bin, args, { cwd: options.cwd, env, timeoutMs: 45_000 });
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
