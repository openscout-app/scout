/**
 * Scout Hub's pull connector for Claude Managed Agents. Anthropic already keeps
 * each session's full event history, so nothing runs in the sandbox: the
 * runtime lists recent sessions with an API key, fetches the events it has not
 * mirrored yet, and appends them to local files that the Managed Agents tail
 * source reads.
 *
 * Under <OPENSCOUT_HOME>/hub:
 *   managed-agents.json         API key, label and look-back window (0600)
 *   managed-agents.state.json   per-session progress (0600)
 *   managed-agents.status.json  what the last pass did
 *   managed-agents/<label>/<session>.jsonl         one event per line, in server order
 *   managed-agents/<label>/<session>.session.json  title, status and agent of the session
 *
 * The connector only reads. It never sends events, archives or deletes.
 *
 * Each pass lists only sessions created inside the look-back window
 * (lookbackDays, 7 by default). A session created before the window is no
 * longer listed, so it stops syncing: its mirror keeps what was pulled, and new
 * events on it are not fetched. Widen the window with
 * `scout hub connect managed-agents --since-days <n>` (at most 90).
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { DEFAULT_MANAGED_CLOUD_MODEL } from "../harness-adapter/runtime-descriptors.js";
import { resolveHubHome, resolveManagedAgentsMirrorRoot, type ManagedAgentsSessionMeta } from "./state.js";

export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const ANTHROPIC_VERSION = "2023-06-01";
export const MANAGED_AGENTS_BETA = "managed-agents-2026-04-01";

class AnthropicApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "AnthropicApiError";
  }
}

export type ManagedAgentsSendEvent =
  | { type: "user.message"; content: Array<{ type: "text"; text: string }> }
  | { type: "user.interrupt" }
  | { type: "user.tool_confirmation"; tool_use_id: string; result: "allow" | "deny"; deny_message?: string };

export type ManagedAgentsFileLike = {
  id: string;
  filename: string;
  size_bytes?: number;
  mime_type?: string | null;
  created_at?: string;
  downloadable?: boolean;
  scope_id?: string | null;
};

export type ManagedAgentsArtifact = {
  id: string;
  filename: string;
  sizeBytes: number | null;
  mimeType: string | null;
  createdAt: string | null;
  downloadable: boolean;
};

export type ManagedAgentsClient = {
  beta: {
    sessions: {
      list(query: Record<string, string | number | boolean | undefined>): AsyncIterable<SessionLike>;
      retrieve?(sessionId: string): Promise<SessionLike>;
      events: {
        list(sessionId: string, query: Record<string, string | number | boolean | undefined>): AsyncIterable<EventLike>;
        send?(sessionId: string, body: { events: ManagedAgentsSendEvent[] }): Promise<{ data?: EventLike[] }>;
      };
    };
    files?: {
      list(query: Record<string, string | number | boolean | undefined>): AsyncIterable<ManagedAgentsFileLike>;
      download(fileId: string): Promise<{ bytes: Uint8Array; contentType: string | null }>;
    };
  };
};

type PageResponse<T> = { data?: T[]; next_page?: string | null };

function redactApiKey(text: string, apiKey: string): string {
  if (!apiKey || !text) return text;
  return text.split(apiKey).join("[redacted]");
}

function createManagedAgentsFetchClient(options: {
  apiKey: string;
  baseURL?: string;
  maxRetries?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): ManagedAgentsClient {
  const baseUrl = (options.baseURL || DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/u, "");
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const fetchImpl = options.fetchImpl ?? fetch;

  function headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "x-api-key": options.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      "anthropic-beta": MANAGED_AGENTS_BETA,
      ...extra,
    };
  }

  async function parseErrorResponse(response: Response): Promise<AnthropicApiError> {
    const text = await response.text().catch(() => "");
    let message = text.trim() || response.statusText || `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      if (parsed?.error?.message) message = parsed.error.message;
    } catch { /* plain text */ }
    return new AnthropicApiError(response.status, redactApiKey(message, options.apiKey));
  }

  async function requestJson<T>(
    method: "GET" | "POST",
    path: string,
    opts: {
      params?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      retry?: boolean;
    } = {},
  ): Promise<T> {
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(opts.params ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const attempts = opts.retry === false ? 0 : maxRetries;
    let lastError: unknown;
    for (let attempt = 0; attempt <= attempts; attempt++) {
      try {
        const response = await fetchImpl(url.toString(), {
          method,
          headers: headers({
            accept: "application/json",
            ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
          }),
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.ok) {
          return (await response.json()) as T;
        }
        const err = await parseErrorResponse(response);
        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt >= attempts) throw err;
        lastError = err;
      } catch (error) {
        if (error instanceof AnthropicApiError) {
          const retryable = error.status === 429 || error.status >= 500;
          if (!retryable || attempt >= attempts) throw error;
          lastError = error;
        } else if (attempt >= attempts) {
          throw new Error(redactApiKey(error instanceof Error ? error.message : String(error), options.apiKey));
        } else {
          lastError = error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
    throw lastError;
  }

  async function downloadBytes(path: string): Promise<{ bytes: Uint8Array; contentType: string | null }> {
    const url = new URL(`${baseUrl}${path}`);
    const response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: headers({ accept: "*/*" }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { bytes, contentType: response.headers.get("content-type") };
  }

  async function* paginate<T>(path: string, query: Record<string, string | number | boolean | undefined>): AsyncIterable<T> {
    let page: string | undefined;
    while (true) {
      const result = await requestJson<PageResponse<T>>("GET", path, {
        params: page ? { ...query, page } : query,
      });
      for (const item of result.data ?? []) yield item;
      if (!result.next_page) break;
      page = result.next_page;
    }
  }

  return {
    beta: {
      sessions: {
        list: (query) => paginate<SessionLike>("/v1/sessions", query),
        retrieve: (sessionId) => requestJson<SessionLike>("GET", `/v1/sessions/${encodeURIComponent(sessionId)}`),
        events: {
          list: (sessionId, query) => paginate<EventLike>(`/v1/sessions/${encodeURIComponent(sessionId)}/events`, query),
          // Never auto-retry POST event writes to avoid duplicate user messages or confirmations.
          send: (sessionId, body) =>
            requestJson<{ data?: EventLike[] }>("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/events`, {
              body,
              retry: false,
            }),
        },
      },
      files: {
        list: (query) => paginate<ManagedAgentsFileLike>("/v1/files", query),
        download: (fileId) => downloadBytes(`/v1/files/${encodeURIComponent(fileId)}/content`),
      },
    },
  };
}

export { resolveManagedAgentsMirrorRoot, type ManagedAgentsSessionMeta };

const CONFIG_FILE = "managed-agents.json";
const STATE_FILE = "managed-agents.state.json";
const STATUS_FILE = "managed-agents.status.json";
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/u;

export type ManagedAgentsConfig = {
  v: 1;
  /** Folder name for this workspace's sessions under the mirror root. */
  label: string;
  apiKey: string;
  /** Only for tests and proxies; the SDK default otherwise. */
  baseURL?: string;
  /** How far back to list sessions, by creation time. Older sessions stop syncing. */
  lookbackDays: number;
  createdAt: string;
};


type SessionProgress = {
  updatedAt: string;
  /** processed_at of the newest mirrored event. */
  lastProcessedAt: string | null;
  /** Ids of the mirrored events that share lastProcessedAt, so a resume skips them. */
  idsAtLast: string[];
  events: number;
};

type ProgressState = { v: 1; sessions: Record<string, SessionProgress> };

export type ManagedAgentsPullSummary = {
  at: string;
  configured: boolean;
  listed: number;
  changed: number;
  appended: number;
  sessions: string[];
  error?: string;
  /** True when this pass did nothing because another pass held the lock. */
  busy?: boolean;
  notes: string[];
};


function writePrivateJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function isValidManagedAgentsLabel(label: string): boolean {
  return LABEL.test(label) && label !== "." && label !== "..";
}

export function loadManagedAgentsConfig(home = resolveHubHome()): ManagedAgentsConfig | null {
  const config = readJson<ManagedAgentsConfig>(join(home, CONFIG_FILE));
  if (!config) return null;
  if (config.v !== 1 || typeof config.apiKey !== "string" || !config.apiKey || !isValidManagedAgentsLabel(config.label ?? "")) {
    throw new Error(`${join(home, CONFIG_FILE)} is not a valid Managed Agents config`);
  }
  return config;
}

export function saveManagedAgentsConfig(config: ManagedAgentsConfig, home = resolveHubHome()): void {
  if (!isValidManagedAgentsLabel(config.label)) throw new Error(`Label "${config.label}" must be letters, digits, dot, dash or underscore`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writePrivateJson(join(home, CONFIG_FILE), config);
}

/** Removes the key and progress. Mirrored sessions stay, like other transcripts. */
export function removeManagedAgentsConfig(home = resolveHubHome()): boolean {
  const existed = existsSync(join(home, CONFIG_FILE));
  for (const name of [CONFIG_FILE, STATE_FILE, STATUS_FILE]) rmSync(join(home, name), { force: true });
  return existed;
}

export function readManagedAgentsStatus(home = resolveHubHome()): ManagedAgentsPullSummary | null {
  try {
    return readJson<ManagedAgentsPullSummary>(join(home, STATUS_FILE));
  } catch {
    return null;
  }
}

export function isValidManagedAgentsSessionId(sessionId: string): boolean {
  return SESSION_ID.test(sessionId);
}

export function managedAgentsSessionPaths(root: string, label: string, sessionId: string): { events: string; meta: string } | null {
  if (!isValidManagedAgentsLabel(label) || !SESSION_ID.test(sessionId)) return null;
  const dir = join(root, label);
  return { events: join(dir, `${sessionId}.jsonl`), meta: join(dir, `${sessionId}.session.json`) };
}

export function findManagedAgentsMirrorFiles(
  sessionId: string,
  mirrorRoot = resolveManagedAgentsMirrorRoot(),
): { label: string; eventsPath: string; metaPath: string } | null {
  const clean = sessionId.trim();
  if (!clean || !SESSION_ID.test(clean) || basename(clean) !== clean) return null;
  let labels: string[];
  try {
    labels = readdirSync(mirrorRoot);
  } catch {
    return null;
  }
  let newest: { label: string; eventsPath: string; metaPath: string; mtimeMs: number } | null = null;
  for (const label of labels) {
    if (!isValidManagedAgentsLabel(label)) continue;
    const paths = managedAgentsSessionPaths(mirrorRoot, label, clean);
    if (!paths) continue;
    try {
      const st = statSync(paths.events);
      if (!st.isFile()) continue;
      if (!newest || st.mtimeMs > newest.mtimeMs) {
        newest = { label, eventsPath: paths.events, metaPath: paths.meta, mtimeMs: st.mtimeMs };
      }
    } catch { /* missing or not a dir */ }
  }
  return newest ? { label: newest.label, eventsPath: newest.eventsPath, metaPath: newest.metaPath } : null;
}

export function readManagedAgentsSessionMeta(metaPath: string): ManagedAgentsSessionMeta | null {
  try {
    return readJson<ManagedAgentsSessionMeta>(metaPath);
  } catch {
    return null;
  }
}

export function resolveManagedAgentsApiConfig(options: {
  home?: string;
  env?: NodeJS.ProcessEnv;
} = {}): ManagedAgentsConfig | null {
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  try {
    const stored = loadManagedAgentsConfig(home);
    if (stored) return stored;
  } catch {
    // Fall through to env fallback if config file is missing/unreadable.
  }
  const envKey = env.ANTHROPIC_API_KEY?.trim();
  if (!envKey) return null;
  const baseURL = env.ANTHROPIC_BASE_URL?.trim();
  return {
    v: 1,
    label: "anthropic",
    apiKey: envKey,
    ...(baseURL ? { baseURL } : {}),
    lookbackDays: 7,
    createdAt: "",
  };
}

type SessionLike = {
  id: string;
  title?: string | null;
  status: string;
  agent?: { id: string; name: string; version: number } | null;
  metadata?: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  archived_at?: string | null;
};

type EventLike = { id: string; type: string; processed_at?: string | null };

function recoverProgressFromExistingJsonl(eventsPath: string): SessionProgress {
  const progress: SessionProgress = { updatedAt: "", lastProcessedAt: null, idsAtLast: [], events: 0 };
  try {
    const raw = readFileSync(eventsPath, "utf8");
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<EventLike>;
        progress.events += 1;
        if (typeof parsed.processed_at === "string" && parsed.processed_at) {
          if (!progress.lastProcessedAt || parsed.processed_at > progress.lastProcessedAt) {
            progress.lastProcessedAt = parsed.processed_at;
            progress.idsAtLast = typeof parsed.id === "string" && parsed.id ? [parsed.id] : [];
          } else if (parsed.processed_at === progress.lastProcessedAt && typeof parsed.id === "string" && parsed.id) {
            if (!progress.idsAtLast.includes(parsed.id)) progress.idsAtLast.push(parsed.id);
          }
        }
      } catch { /* ignore partial line */ }
    }
  } catch { /* unreadable */ }
  return progress;
}

function metaFromSession(
  session: SessionLike,
  existingOrigin?: "scout" | "external",
): ManagedAgentsSessionMeta {
  const metaSource = typeof session.metadata?.source === "string" ? session.metadata.source.trim().toLowerCase() : "";
  const origin: "scout" | "external" = existingOrigin === "scout"
    ? "scout"
    : metaSource.startsWith("scout-")
      ? "scout"
      : existingOrigin ?? "external";
  return {
    id: session.id,
    title: session.title ?? null,
    status: session.status,
    agent: session.agent ? { id: session.agent.id, name: session.agent.name, version: session.agent.version } : null,
    origin,
    createdAt: session.created_at,
    updatedAt: session.updated_at,
    archivedAt: session.archived_at ?? null,
  };
}

export type ManagedAgentsPullerOptions = {
  home?: string;
  mirrorRoot?: string;
  intervalMs?: number;
  /** Upper bound on sessions listed per pass. */
  maxSessions?: number;
  /** Builds the client; tests pass one pointed at a fake server. */
  client?: (config: ManagedAgentsConfig) => ManagedAgentsClient;
  /** Retry count for transient 429/5xx API errors (default 2). */
  maxRetries?: number;
  /** Optional fetch implementation override (for tests). */
  fetchImpl?: typeof fetch;
  /** Optional process env override (for tests). */
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  now?: () => number;
};

export class ManagedAgentsPuller {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<ManagedAgentsPullSummary> | null = null;
  private stopped = true;
  private lastError: string | null = null;

  constructor(private readonly options: ManagedAgentsPullerOptions = {}) {}

  private get home(): string {
    return this.options.home ?? resolveHubHome();
  }

  private get mirrorRoot(): string {
    return this.options.mirrorRoot ?? resolveManagedAgentsMirrorRoot();
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(2_000);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.pullOnce().finally(() => this.schedule(this.options.intervalMs ?? 15_000));
    }, delayMs);
    this.timer.unref?.();
  }

  /** One pass. Concurrent calls share the pass in progress. */
  pullOnce(): Promise<ManagedAgentsPullSummary> {
    this.running ??= this.pass().finally(() => { this.running = null; });
    return this.running;
  }

  /** Fast single-session refresh (used immediately after cloud actuation). */
  async pullSessionById(sessionId: string): Promise<{ ok: boolean; appended: number; status?: string; error?: string }> {
    const cleanId = sessionId.trim();
    if (!isValidManagedAgentsSessionId(cleanId)) {
      return { ok: false, appended: 0, error: "invalid session id" };
    }
    const config = resolveManagedAgentsApiConfig({ home: this.home, env: this.options.env });
    if (!config) {
      return { ok: false, appended: 0, error: "Managed Agents API key is not configured" };
    }
    const existingMirror = findManagedAgentsMirrorFiles(cleanId, this.mirrorRoot);
    const effectiveConfig: ManagedAgentsConfig = existingMirror
      ? { ...config, label: existingMirror.label }
      : config;
    const statePath = join(this.home, STATE_FILE);
    let state: ProgressState = { v: 1, sessions: {} };
    try {
      state = readJson<ProgressState>(statePath) ?? { v: 1, sessions: {} };
    } catch { /* start clean */ }

    try {
      const client = managedAgentsClient(effectiveConfig, this.options);
      let session: SessionLike;
      if (client.beta.sessions.retrieve) {
        session = await client.beta.sessions.retrieve(cleanId);
      } else {
        const meta = existingMirror ? readManagedAgentsSessionMeta(existingMirror.metaPath) : null;
        session = {
          id: cleanId,
          title: meta?.title ?? null,
          status: meta?.status ?? "running",
          agent: meta?.agent ?? null,
          created_at: meta?.createdAt ?? new Date().toISOString(),
          updated_at: new Date().toISOString(),
          archived_at: meta?.archivedAt ?? null,
        };
      }
      const appended = await this.pullSession(client, effectiveConfig, session, state);
      try {
        mkdirSync(this.home, { recursive: true, mode: 0o700 });
        writePrivateJson(statePath, state);
      } catch { /* state persistence is best effort */ }
      return { ok: true, appended, status: session.status };
    } catch (error) {
      return { ok: false, appended: 0, error: redactApiKey(describeError(error), effectiveConfig.apiKey) };
    }
  }

  private async pass(): Promise<ManagedAgentsPullSummary> {
    const now = this.options.now?.() ?? Date.now();
    const summary: ManagedAgentsPullSummary = { at: new Date(now).toISOString(), configured: false, listed: 0, changed: 0, appended: 0, sessions: [], notes: [] };
    let config: ManagedAgentsConfig | null;
    try {
      config = loadManagedAgentsConfig(this.home);
    } catch (error) {
      summary.error = error instanceof Error ? error.message : String(error);
      return this.finish(summary);
    }
    if (!config) return summary;
    summary.configured = true;

    const lock = join(this.home, "managed-agents.lock");
    try {
      mkdirSync(lock);
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs < 5 * 60_000) { summary.busy = true; summary.notes.push("another pull is running"); return summary; }
      } catch { /* gone already */ }
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
    }
    try {
      const client = managedAgentsClient(config, this.options);
      await this.pull(client, config, now, summary);
      this.lastError = null;
    } catch (error) {
      summary.error = describeError(error);
    }
    try {
      return this.finish(summary);
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }

  private async pull(client: ManagedAgentsClient, config: ManagedAgentsConfig, now: number, summary: ManagedAgentsPullSummary): Promise<void> {
    const statePath = join(this.home, STATE_FILE);
    const state = readJson<ProgressState>(statePath) ?? { v: 1, sessions: {} };
    const since = new Date(now - Math.max(1, config.lookbackDays) * 86_400_000).toISOString();
    const max = this.options.maxSessions ?? 200;
    const changed: SessionLike[] = [];
    for await (const session of client.beta.sessions.list({ "created_at[gte]": since, order: "desc", limit: 100, include_archived: true })) {
      summary.listed += 1;
      const paths = managedAgentsSessionPaths(this.mirrorRoot, config.label, session.id);
      if (!paths) { summary.notes.push(`${session.id}: not a session id Scout accepts`); continue; }
      const progress = state.sessions[session.id];
      if (!progress || progress.updatedAt !== session.updated_at || !existsSync(paths.events)) changed.push(session);
      if (summary.listed >= max) break;
    }
    summary.changed = changed.length;
    // Oldest first, so a pass cut short by an error still advances in order.
    for (const session of changed.reverse()) {
      try {
        const appended = await this.pullSession(client, config, session, state);
        summary.appended += appended;
        if (appended > 0) summary.sessions.push(`${config.label}/${session.id}`);
      } finally {
        writePrivateJson(statePath, state);
      }
    }
  }

  private async pullSession(client: ManagedAgentsClient, config: ManagedAgentsConfig, session: SessionLike, state: ProgressState): Promise<number> {
    const paths = managedAgentsSessionPaths(this.mirrorRoot, config.label, session.id)!;
    mkdirSync(join(this.mirrorRoot, config.label), { recursive: true, mode: 0o700 });
    const previous = state.sessions[session.id];
    const fileExists = existsSync(paths.events);
    let progress: SessionProgress;
    if (previous && fileExists) {
      progress = { ...previous, idsAtLast: [...previous.idsAtLast] };
    } else if (fileExists) {
      progress = recoverProgressFromExistingJsonl(paths.events);
    } else {
      progress = { updatedAt: "", lastProcessedAt: null, idsAtLast: [], events: 0 };
      writeFileSync(paths.events, "", { mode: 0o600 });
    }

    const skip = new Set(progress.idsAtLast);
    const query = { order: "asc" as const, limit: 1000, ...(progress.lastProcessedAt ? { "created_at[gte]": progress.lastProcessedAt } : {}) };
    let batch = "";
    let appended = 0;
    const flush = () => {
      if (batch) appendFileSync(paths.events, batch);
      batch = "";
    };
    try {
      for await (const event of client.beta.sessions.events.list(session.id, query) as AsyncIterable<EventLike>) {
        // A queued user message has no processed_at yet; take it once it is processed.
        if (!event.processed_at) continue;
        if (progress.lastProcessedAt && event.processed_at < progress.lastProcessedAt) continue;
        if (event.processed_at === progress.lastProcessedAt && skip.has(event.id)) continue;
        batch += `${JSON.stringify(event)}\n`;
        appended += 1;
        if (event.processed_at !== progress.lastProcessedAt) {
          progress.lastProcessedAt = event.processed_at;
          progress.idsAtLast = [];
          skip.clear();
        }
        progress.idsAtLast.push(event.id);
        skip.add(event.id);
        if (batch.length > 1 << 20) flush();
      }
    } finally {
      // Keep what was written, even when a page fails; updatedAt moves only on
      // a complete read, so the next pass resumes this session from here.
      flush();
      progress.events += appended;
      state.sessions[session.id] = progress;
    }
    progress.updatedAt = session.updated_at;
    const existingMeta = readManagedAgentsSessionMeta(paths.meta);
    writePrivateJson(paths.meta, metaFromSession(session, existingMeta?.origin));
    return appended;
  }

  private finish(summary: ManagedAgentsPullSummary): ManagedAgentsPullSummary {
    if (summary.error && summary.error !== this.lastError) this.options.log?.(`[openscout-runtime] Managed Agents pull failed: ${summary.error}`);
    this.lastError = summary.error ?? null;
    if (summary.configured || summary.error) {
      try {
        mkdirSync(this.home, { recursive: true, mode: 0o700 });
        writePrivateJson(join(this.home, STATUS_FILE), summary);
      } catch { /* status is best effort */ }
    }
    return summary;
  }
}

function managedAgentsClient(config: ManagedAgentsConfig, options: ManagedAgentsPullerOptions): ManagedAgentsClient {
  return options.client?.(config)
    ?? createManagedAgentsFetchClient({
      apiKey: config.apiKey,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      maxRetries: options.maxRetries ?? 2,
      timeoutMs: 60_000,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
}

export type ManagedAgentsActuatorOptions = {
  home?: string;
  mirrorRoot?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  client?: (config: ManagedAgentsConfig) => ManagedAgentsClient;
  /** Skip immediate mirror refresh after sending events (default false). */
  skipRefresh?: boolean;
  timeoutMs?: number;
};

export type ManagedAgentsActuationResult = {
  ok: boolean;
  sessionId: string;
  code: string;
  detail: string;
  eventIds?: string[];
  refreshed?: boolean;
  appended?: number;
  sessionStatus?: string;
  httpStatus?: number;
};

export async function refreshManagedAgentsSession(
  sessionId: string,
  options: ManagedAgentsActuatorOptions = {},
): Promise<{ ok: boolean; appended: number; status?: string; error?: string }> {
  const puller = new ManagedAgentsPuller({
    home: options.home,
    mirrorRoot: options.mirrorRoot,
    env: options.env,
    fetchImpl: options.fetchImpl,
    client: options.client,
    maxRetries: 0,
  });
  return puller.pullSessionById(sessionId);
}

export async function sendManagedAgentsEvents(
  sessionId: string,
  events: ManagedAgentsSendEvent[],
  options: ManagedAgentsActuatorOptions = {},
): Promise<ManagedAgentsActuationResult> {
  const cleanId = sessionId.trim();
  if (!isValidManagedAgentsSessionId(cleanId)) {
    return { ok: false, sessionId: cleanId, code: "invalid_session", detail: "Invalid Managed Agents session id.", httpStatus: 400 };
  }
  if (!events.length) {
    return { ok: false, sessionId: cleanId, code: "invalid_events", detail: "At least one event is required.", httpStatus: 400 };
  }
  const config = resolveManagedAgentsApiConfig({ home: options.home, env: options.env });
  if (!config) {
    return {
      ok: false,
      sessionId: cleanId,
      code: "managed_agents_unconfigured",
      detail: "Managed Agents API key is not configured on this host.",
      httpStatus: 503,
    };
  }

  try {
    const client = options.client?.(config) ?? createManagedAgentsFetchClient({
      apiKey: config.apiKey,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      maxRetries: 0,
      timeoutMs: options.timeoutMs ?? 30_000,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    if (!client.beta.sessions.events.send) {
      return {
        ok: false,
        sessionId: cleanId,
        code: "unsupported_client",
        detail: "Managed Agents client does not support sending events.",
        httpStatus: 501,
      };
    }
    const response = await client.beta.sessions.events.send(cleanId, { events });
    const eventIds = (response?.data ?? [])
      .map((item) => item?.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);

    let refreshed = false;
    let appended = 0;
    let sessionStatus: string | undefined;
    if (!options.skipRefresh) {
      const pull = await refreshManagedAgentsSession(cleanId, options).catch(() => null);
      if (pull?.ok) {
        refreshed = true;
        appended = pull.appended;
        sessionStatus = pull.status;
      }
    }

    return {
      ok: true,
      sessionId: cleanId,
      code: "accepted",
      detail: "Sent event to Claude Managed Agents session.",
      ...(eventIds.length > 0 ? { eventIds } : {}),
      refreshed,
      appended,
      ...(sessionStatus ? { sessionStatus } : {}),
      httpStatus: 200,
    };
  } catch (error) {
    const httpStatus = error instanceof AnthropicApiError ? error.status : 502;
    const detail = redactApiKey(describeError(error), config.apiKey);
    const code = httpStatus === 401 || httpStatus === 403
      ? "auth_failed"
      : httpStatus === 404
        ? "not_found"
        : httpStatus === 409
          ? "session_conflict"
          : httpStatus === 429
            ? "rate_limited"
            : "upstream_failed";
    return { ok: false, sessionId: cleanId, code, detail, httpStatus };
  }
}

export async function steerManagedAgentsSession(
  sessionId: string,
  prompt: string,
  options: ManagedAgentsActuatorOptions = {},
): Promise<ManagedAgentsActuationResult> {
  const text = prompt.trim();
  if (!text) {
    return { ok: false, sessionId, code: "invalid_prompt", detail: "A non-empty prompt is required.", httpStatus: 400 };
  }
  const result = await sendManagedAgentsEvents(
    sessionId,
    [{ type: "user.message", content: [{ type: "text", text }] }],
    options,
  );
  if (result.ok) {
    return { ...result, detail: "Sent user.message to Claude Managed Agents session." };
  }
  return result;
}

export async function interruptManagedAgentsSession(
  sessionId: string,
  options: ManagedAgentsActuatorOptions & { prompt?: string } = {},
): Promise<ManagedAgentsActuationResult> {
  const redirect = options.prompt?.trim();
  const events: ManagedAgentsSendEvent[] = redirect
    ? [
        { type: "user.interrupt" },
        { type: "user.message", content: [{ type: "text", text: redirect }] },
      ]
    : [{ type: "user.interrupt" }];
  const result = await sendManagedAgentsEvents(sessionId, events, options);
  if (result.ok) {
    return {
      ...result,
      detail: redirect
        ? "Sent user.interrupt + redirect user.message to Claude Managed Agents session."
        : "Sent user.interrupt to Claude Managed Agents session.",
    };
  }
  return result;
}

export async function confirmManagedAgentsTool(
  sessionId: string,
  toolUseId: string,
  decision: "allow" | "deny",
  options: ManagedAgentsActuatorOptions & { denyMessage?: string } = {},
): Promise<ManagedAgentsActuationResult> {
  const cleanToolUseId = toolUseId.trim();
  if (!cleanToolUseId || !/^[A-Za-z0-9_-]{1,200}$/u.test(cleanToolUseId)) {
    return { ok: false, sessionId, code: "invalid_call", detail: "Invalid tool_use_id.", httpStatus: 400 };
  }
  const event: ManagedAgentsSendEvent = {
    type: "user.tool_confirmation",
    tool_use_id: cleanToolUseId,
    result: decision,
    ...(decision === "deny" && options.denyMessage?.trim() ? { deny_message: options.denyMessage.trim() } : {}),
  };
  const result = await sendManagedAgentsEvents(sessionId, [event], options);
  if (result.ok) {
    return {
      ...result,
      detail: `Sent user.tool_confirmation (${decision}) for ${cleanToolUseId}.`,
    };
  }
  return result;
}

export async function listManagedAgentsArtifacts(
  sessionId: string,
  options: ManagedAgentsActuatorOptions = {},
): Promise<{ ok: boolean; sessionId: string; artifacts: ManagedAgentsArtifact[]; code?: string; detail?: string; httpStatus?: number }> {
  const cleanId = sessionId.trim();
  if (!isValidManagedAgentsSessionId(cleanId)) {
    return { ok: false, sessionId: cleanId, artifacts: [], code: "invalid_session", detail: "Invalid Managed Agents session id.", httpStatus: 400 };
  }
  const config = resolveManagedAgentsApiConfig({ home: options.home, env: options.env });
  if (!config) {
    return {
      ok: false,
      sessionId: cleanId,
      artifacts: [],
      code: "managed_agents_unconfigured",
      detail: "Managed Agents API key is not configured on this host.",
      httpStatus: 503,
    };
  }
  try {
    const client = options.client?.(config) ?? createManagedAgentsFetchClient({
      apiKey: config.apiKey,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      maxRetries: 1,
      timeoutMs: options.timeoutMs ?? 30_000,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    if (!client.beta.files) {
      return { ok: false, sessionId: cleanId, artifacts: [], code: "unsupported_client", detail: "Files API unavailable.", httpStatus: 501 };
    }
    const artifacts: ManagedAgentsArtifact[] = [];
    for await (const file of client.beta.files.list({ scope_id: cleanId })) {
      artifacts.push({
        id: file.id,
        filename: file.filename,
        sizeBytes: typeof file.size_bytes === "number" && Number.isFinite(file.size_bytes) ? file.size_bytes : null,
        mimeType: typeof file.mime_type === "string" && file.mime_type.trim() ? file.mime_type.trim() : null,
        createdAt: typeof file.created_at === "string" && file.created_at.trim() ? file.created_at.trim() : null,
        downloadable: file.downloadable === true,
      });
    }
    return { ok: true, sessionId: cleanId, artifacts, httpStatus: 200 };
  } catch (error) {
    const httpStatus = error instanceof AnthropicApiError ? error.status : 502;
    return {
      ok: false,
      sessionId: cleanId,
      artifacts: [],
      code: httpStatus === 401 || httpStatus === 403 ? "auth_failed" : "upstream_failed",
      detail: redactApiKey(describeError(error), config.apiKey),
      httpStatus,
    };
  }
}

export async function downloadManagedAgentsArtifact(
  sessionId: string,
  fileId: string,
  options: ManagedAgentsActuatorOptions = {},
): Promise<
  | { ok: true; sessionId: string; fileId: string; filename: string; contentType: string; bytes: Uint8Array }
  | { ok: false; sessionId: string; fileId: string; code: string; detail: string; httpStatus: number }
> {
  const cleanId = sessionId.trim();
  const cleanFileId = fileId.trim();
  if (!isValidManagedAgentsSessionId(cleanId)) {
    return { ok: false, sessionId: cleanId, fileId: cleanFileId, code: "invalid_session", detail: "Invalid Managed Agents session id.", httpStatus: 400 };
  }
  if (!cleanFileId || !/^[A-Za-z0-9_-]{1,200}$/u.test(cleanFileId)) {
    return { ok: false, sessionId: cleanId, fileId: cleanFileId, code: "invalid_file", detail: "Invalid artifact file id.", httpStatus: 400 };
  }
  const listed = await listManagedAgentsArtifacts(cleanId, options);
  if (!listed.ok) {
    return {
      ok: false,
      sessionId: cleanId,
      fileId: cleanFileId,
      code: listed.code ?? "upstream_failed",
      detail: listed.detail ?? "Could not list session artifacts.",
      httpStatus: listed.httpStatus ?? 502,
    };
  }
  const target = listed.artifacts.find((artifact) => artifact.id === cleanFileId);
  if (!target) {
    return {
      ok: false,
      sessionId: cleanId,
      fileId: cleanFileId,
      code: "not_found",
      detail: "Artifact does not belong to this session.",
      httpStatus: 404,
    };
  }
  if (!target.downloadable) {
    return {
      ok: false,
      sessionId: cleanId,
      fileId: cleanFileId,
      code: "not_downloadable",
      detail: "Artifact is not downloadable.",
      httpStatus: 409,
    };
  }
  const config = resolveManagedAgentsApiConfig({ home: options.home, env: options.env });
  if (!config) {
    return {
      ok: false,
      sessionId: cleanId,
      fileId: cleanFileId,
      code: "managed_agents_unconfigured",
      detail: "Managed Agents API key is not configured on this host.",
      httpStatus: 503,
    };
  }
  try {
    const client = options.client?.(config) ?? createManagedAgentsFetchClient({
      apiKey: config.apiKey,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      maxRetries: 0,
      timeoutMs: options.timeoutMs ?? 60_000,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    const downloaded = await client.beta.files!.download(cleanFileId);
    return {
      ok: true,
      sessionId: cleanId,
      fileId: cleanFileId,
      filename: target.filename,
      contentType: downloaded.contentType || target.mimeType || "application/octet-stream",
      bytes: downloaded.bytes,
    };
  } catch (error) {
    const httpStatus = error instanceof AnthropicApiError ? error.status : 502;
    return {
      ok: false,
      sessionId: cleanId,
      fileId: cleanFileId,
      code: httpStatus === 401 || httpStatus === 403 ? "auth_failed" : "upstream_failed",
      detail: redactApiKey(describeError(error), config.apiKey),
      httpStatus,
    };
  }
}

export type ManagedAgentsConnectResult =
  /** The first pull ran with the new key. */
  | { status: "pulled"; summary: ManagedAgentsPullSummary }
  /** Another pull held the lock; one listing call proved the key, and the next pass pulls. */
  | { status: "verified"; summary: ManagedAgentsPullSummary }
  /** The key could not read sessions; the config on disk is what it was before. */
  | { status: "failed"; error: string; restoredPrevious: boolean };

/**
 * Saves the config and proves it with a first pull. When the pull fails, the
 * config file is put back exactly as it was: the previous key when there was
 * one, otherwise nothing.
 */
export async function connectManagedAgents(config: ManagedAgentsConfig, options: ManagedAgentsPullerOptions = {}): Promise<ManagedAgentsConnectResult> {
  const home = options.home ?? resolveHubHome();
  const configPath = join(home, CONFIG_FILE);
  const statusPath = join(home, STATUS_FILE);
  const read = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : null;
  const before = read(configPath);
  const statusBefore = read(statusPath);
  const putBack = (path: string, content: string) => {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, content, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  };
  const restore = () => {
    if (before === null) { removeManagedAgentsConfig(home); return; }
    putBack(configPath, before);
    // The failed test pull is not the state of the key that stays in use.
    if (statusBefore === null) rmSync(statusPath, { force: true });
    else putBack(statusPath, statusBefore);
  };
  saveManagedAgentsConfig(config, home);
  let summary: ManagedAgentsPullSummary;
  try {
    summary = await new ManagedAgentsPuller({ ...options, home }).pullOnce();
    if (!summary.error && summary.busy) {
      // The pass in progress may still be using the previous key: check this one directly.
      try {
        for await (const _session of managedAgentsClient(config, options).beta.sessions.list({ limit: 1 })) {
          break;
        }
      } catch (error) {
        summary = { ...summary, error: describeError(error) };
      }
      if (!summary.error) return { status: "verified", summary };
    }
  } catch (error) {
    restore();
    throw error;
  }
  if (summary.error) {
    restore();
    return { status: "failed", error: summary.error, restoredPrevious: before !== null };
  }
  return { status: "pulled", summary };
}

function describeError(error: unknown): string {
  if (error instanceof AnthropicApiError) {
    if (error.status === 401) return "the API key was rejected (401)";
    if (error.status === 403) return "the API key cannot read Managed Agents sessions (403)";
    if (error.status === 404) return "the Managed Agents endpoints were not found (404); check the base URL";
    if (error.status === 429) return "rate limited (429); the next pass retries";
    return `Anthropic API ${error.status}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

const DEFAULT_MANAGED_BUDGET_CENTS = "200";
const CLOUD_DEFAULTS_FILE = "managed-agents.cloud-defaults.json";
const DEFAULT_MANAGED_TURN_TIMEOUT_MS = 600_000;
const DEFAULT_MANAGED_POLL_INTERVAL_MS = 1_500;

type ManagedCloudDefaults = {
  environmentId: string;
  agentId: string;
  agentVersion: number;
  model: string;
  createdAt: string;
};

export type CreateManagedAgentsSessionResult =
  | {
      ok: true;
      sessionId: string;
      title: string;
      agentId: string;
      agentName: string;
      model: string;
    }
  | {
      ok: false;
      code: string;
      error: string;
      httpStatus: number;
    };

export type WaitForManagedAgentsTurnResult =
  | {
      ok: true;
      sessionId: string;
      status: string;
      reply: string;
      requiresAction?: boolean;
    }
  | {
      ok: false;
      sessionId: string;
      code: string;
      error: string;
      httpStatus: number;
    };

function readCloudDefaults(home: string): ManagedCloudDefaults | null {
  try {
    const file = join(home, CLOUD_DEFAULTS_FILE);
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ManagedCloudDefaults>;
    if (
      typeof parsed.environmentId === "string"
      && typeof parsed.agentId === "string"
      && typeof parsed.agentVersion === "number"
      && typeof parsed.model === "string"
    ) {
      return parsed as ManagedCloudDefaults;
    }
    return null;
  } catch {
    return null;
  }
}

function writeCloudDefaults(home: string, record: ManagedCloudDefaults): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writePrivateJson(join(home, CLOUD_DEFAULTS_FILE), record);
}

function extractManagedAssistantText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string" && record.text.trim()) {
      parts.push(record.text.trim());
    }
  }
  return parts.join("\n").trim();
}

export function countManagedAgentsMirrorLines(
  sessionId: string,
  options: { mirrorRoot?: string; env?: NodeJS.ProcessEnv } = {},
): number {
  const mirror = findManagedAgentsMirrorFiles(sessionId, options.mirrorRoot?.trim() || resolveManagedAgentsMirrorRoot(options.env));
  if (!mirror) return 0;
  try {
    const raw = readFileSync(mirror.eventsPath, "utf8");
    return raw.split(/\r?\n/u).filter((line) => line.trim().length > 0).length;
  } catch {
    return 0;
  }
}

function readManagedAgentsTurnOutcome(
  sessionId: string,
  afterLineCount: number,
  options: { mirrorRoot?: string; env?: NodeJS.ProcessEnv } = {},
): { reply: string; requiresAction: boolean; sawTurnEnd: boolean } {
  const mirror = findManagedAgentsMirrorFiles(sessionId, options.mirrorRoot?.trim() || resolveManagedAgentsMirrorRoot(options.env));
  if (!mirror) return { reply: "", requiresAction: false, sawTurnEnd: false };
  try {
    const lines = readFileSync(mirror.eventsPath, "utf8")
      .split(/\r?\n/u)
      .filter((line) => line.trim().length > 0);
    const slice = lines.slice(Math.max(0, afterLineCount));
    const messages: string[] = [];
    let requiresAction = false;
    let sawTurnEnd = false;
    for (const line of slice) {
      let record: Record<string, unknown>;
      try { record = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (record.type === "agent.message") {
        const text = extractManagedAssistantText(record.content);
        if (text) messages.push(text);
      } else if (record.type === "session.status_idle") {
        sawTurnEnd = true;
        const stopReason = record.stop_reason && typeof record.stop_reason === "object"
          ? (record.stop_reason as Record<string, unknown>)
          : null;
        if (stopReason?.type === "requires_action") requiresAction = true;
      } else if (record.type === "session.status_terminated") {
        sawTurnEnd = true;
      }
    }
    return { reply: messages.join("\n\n").trim(), requiresAction, sawTurnEnd };
  } catch {
    return { reply: "", requiresAction: false, sawTurnEnd: false };
  }
}

export async function createManagedAgentsSession(input: {
  prompt: string;
  title?: string;
  model?: string | null;
  budgetCents?: string;
  source?: string;
  home?: string;
  mirrorRoot?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<CreateManagedAgentsSessionResult> {
  const env = input.env ?? process.env;
  const prompt = input.prompt.trim();
  if (!prompt) {
    return { ok: false, code: "empty_prompt", error: "A prompt is required to start a cloud session.", httpStatus: 400 };
  }
  const home = input.home ?? resolveHubHome(env);
  const config = resolveManagedAgentsApiConfig({ home, env });
  if (!config) {
    return {
      ok: false,
      code: "not_configured",
      error: "Claude Managed Agents is not connected. Run `scout hub connect managed-agents` first.",
      httpStatus: 503,
    };
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const baseUrl = (config.baseURL || DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/u, "");
  const model = input.model?.trim() || env.OPENSCOUT_MANAGED_AGENTS_MODEL?.trim() || DEFAULT_MANAGED_CLOUD_MODEL;
  const budgetCents = input.budgetCents?.trim() || env.HOSTED_AGENT_BUDGET_CENTS?.trim() || DEFAULT_MANAGED_BUDGET_CENTS;

  async function anthropicPost<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "x-api-key": config!.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "anthropic-beta": MANAGED_AGENTS_BETA,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: input.signal ?? AbortSignal.timeout(30_000),
    });
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      let detail = text.trim() || response.statusText || `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } };
        if (parsed?.error?.message) detail = parsed.error.message;
      } catch { /* plain text */ }
      throw Object.assign(new Error(redactApiKey(detail, config!.apiKey)), { status: response.status });
    }
    return JSON.parse(text) as T;
  }

  try {
    let defaults = readCloudDefaults(home);
    if (!defaults || defaults.model !== model) {
      const environmentId = defaults?.environmentId ?? (
        await anthropicPost<{ id: string }>("/v1/environments", {
          name: "scout-cloud-default",
          config: {
            type: "cloud",
            networking: { type: "limited", allow_package_managers: false, allow_mcp_servers: true },
          },
        })
      ).id;
      const agent = await anthropicPost<{ id: string; version: number; name?: string }>("/v1/agents", {
        name: `Scout Cloud (${model})`,
        model,
        system: "You are a cloud agent started from OpenScout. Complete the user's request clearly and concisely.",
        tools: [
          {
            type: "agent_toolset_20260401",
            default_config: { enabled: true, permission_policy: { type: "auto" } },
          },
        ],
      });
      defaults = {
        environmentId,
        agentId: agent.id,
        agentVersion: agent.version,
        model,
        createdAt: new Date().toISOString(),
      };
      try { writeCloudDefaults(home, defaults); } catch { /* non-fatal cache write */ }
    }

    const firstLine = prompt.replace(/\s+/gu, " ").trim();
    const title = input.title?.trim().slice(0, 120)
      || (firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine || "Cloud session");
    const created = await anthropicPost<{ id: string; title?: string; agent?: { id?: string; name?: string } }>("/v1/sessions", {
      agent: { type: "agent", id: defaults.agentId, version: defaults.agentVersion },
      environment_id: defaults.environmentId,
      title,
      budget: { type: "limit", max_list_cost: { amount: budgetCents, currency: "USD" } },
      metadata: { source: input.source?.trim() || "scout-broker" },
      initial_events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }],
    });

    await refreshManagedAgentsSession(created.id, { home, mirrorRoot: input.mirrorRoot, env, fetchImpl }).catch(() => undefined);
    // Stamp origin: "scout" even if the upstream session metadata omits it.
    const mirror = findManagedAgentsMirrorFiles(created.id, input.mirrorRoot?.trim() || resolveManagedAgentsMirrorRoot(env));
    if (mirror) {
      const existing = readManagedAgentsSessionMeta(mirror.metaPath);
      if (existing && existing.origin !== "scout") {
        writePrivateJson(mirror.metaPath, { ...existing, origin: "scout" });
      }
    }

    return {
      ok: true,
      sessionId: created.id,
      title: created.title || title,
      agentId: created.agent?.id || defaults.agentId,
      agentName: created.agent?.name || `Scout Cloud (${model})`,
      model,
    };
  } catch (error) {
    if (input.signal?.aborted) {
      return { ok: false, code: "aborted", error: "Claude Managed Agents session creation was cancelled.", httpStatus: 499 };
    }
    const status = typeof (error as { status?: unknown })?.status === "number"
      ? (error as { status: number }).status
      : 502;
    const message = error instanceof Error ? redactApiKey(error.message, config.apiKey) : "Failed to create cloud session.";
    return {
      ok: false,
      code: status === 401 || status === 403 ? "auth_failed" : "create_failed",
      error: message,
      httpStatus: status >= 400 && status < 600 ? status : 502,
    };
  }
}

export async function waitForManagedAgentsTurn(
  sessionId: string,
  options: ManagedAgentsActuatorOptions & {
    afterLineCount?: number;
    timeoutMs?: number;
    pollIntervalMs?: number;
    signal?: AbortSignal;
    onProgress?: (status: string) => Promise<void> | void;
  } = {},
): Promise<WaitForManagedAgentsTurnResult> {
  const cleanId = sessionId.trim();
  if (!isValidManagedAgentsSessionId(cleanId)) {
    return { ok: false, sessionId: cleanId, code: "invalid_session", error: "Invalid Managed Agents session id.", httpStatus: 400 };
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_MANAGED_TURN_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_MANAGED_POLL_INTERVAL_MS;
  const afterLineCount = options.afterLineCount ?? 0;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const idleGraceMs = Math.min(4_500, timeoutMs);
  const maxConsecutiveRefreshErrors = 5;
  let sawRunning = false;
  let consecutiveErrors = 0;

  while (true) {
    if (options.signal?.aborted) {
      await interruptManagedAgentsSession(cleanId, options).catch(() => undefined);
      return { ok: false, sessionId: cleanId, code: "aborted", error: "Claude Managed Agents turn was cancelled.", httpStatus: 499 };
    }

    const refreshed = await refreshManagedAgentsSession(cleanId, options);
    if (!refreshed.ok) {
      const errorText = refreshed.error ?? "Failed to poll Claude Managed Agents session.";
      const terminalError = /\b(401|403|404)\b|unauthorized|forbidden|not found|invalid.*api.?key/iu.test(errorText);
      consecutiveErrors += 1;
      if (terminalError || consecutiveErrors >= maxConsecutiveRefreshErrors || Date.now() >= deadline) {
        return {
          ok: false,
          sessionId: cleanId,
          code: "refresh_failed",
          error: errorText,
          httpStatus: terminalError ? 401 : 502,
        };
      }
      await new Promise<void>((resolve) => {
        const onAbort = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          options.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, pollIntervalMs);
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
      continue;
    }
    consecutiveErrors = 0;

    const status = (refreshed.status ?? "").trim().toLowerCase();
    if (status === "running" || status === "rescheduling") {
      sawRunning = true;
    }
    const outcome = readManagedAgentsTurnOutcome(cleanId, afterLineCount, {
      mirrorRoot: options.mirrorRoot,
      env: options.env,
    });
    const idleSettled = status === "idle"
      && (sawRunning || Boolean(outcome.reply) || outcome.requiresAction || Date.now() - startedAt >= idleGraceMs);
    if (status === "terminated" || outcome.sawTurnEnd || idleSettled) {
      return {
        ok: true,
        sessionId: cleanId,
        status: status || "idle",
        reply: outcome.reply || (outcome.requiresAction
          ? "Waiting for tool confirmation in Claude Managed Agents."
          : "Claude Managed Agents turn completed."),
        ...(outcome.requiresAction ? { requiresAction: true } : {}),
      };
    }
    if (options.onProgress && status) {
      await options.onProgress(status);
    }
    if (Date.now() >= deadline) {
      return {
        ok: false,
        sessionId: cleanId,
        code: "timeout",
        error: `Claude Managed Agents turn did not settle within ${Math.round(timeoutMs / 1000)}s.`,
        httpStatus: 504,
      };
    }
    await new Promise<void>((resolve) => {
      const onAbort = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        options.signal?.removeEventListener("abort", onAbort);
        resolve();
      }, pollIntervalMs);
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export type AttachManagedAgentsSessionResult =
  | {
      ok: true;
      sessionId: string;
      sessionRef: string;
      status: string;
      appended: number;
      origin: "scout" | "external";
      alreadyAttached: boolean;
    }
  | {
      ok: false;
      code: string;
      error: string;
      httpStatus: number;
    };

const MANAGED_AGENTS_ATTACH_ID_PATTERN = /^sesn_[A-Za-z0-9_-]{8,120}$/u;

export function normalizeManagedAgentsRefInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/u.test(trimmed)) return null;
  const candidate = trimmed
    .replace(/^session:managed-agents:/iu, "")
    .replace(/^managed-agents:/iu, "")
    .trim();
  if (!MANAGED_AGENTS_ATTACH_ID_PATTERN.test(candidate)) return null;
  return isValidManagedAgentsSessionId(candidate) ? candidate : null;
}

/**
 * Attach an Anthropic Claude Managed Agents session ID (`sesn_...`) on demand
 * by immediately pulling its live metadata and event stream into the local Hub mirror.
 */
export async function attachManagedAgentsSession(
  rawRef: string,
  options: ManagedAgentsActuatorOptions = {},
): Promise<AttachManagedAgentsSessionResult> {
  const cleanId = normalizeManagedAgentsRefInput(rawRef);
  if (!cleanId) {
    return {
      ok: false,
      code: "invalid_session",
      error: "Enter a valid Claude Managed Agents session ID (sesn_...).",
      httpStatus: 400,
    };
  }
  const existing = findManagedAgentsMirrorFiles(cleanId, options.mirrorRoot);
  const refreshed = await refreshManagedAgentsSession(cleanId, options);
  if (!refreshed.ok) {
    if (existing) {
      const meta = readManagedAgentsSessionMeta(existing.metaPath);
      return {
        ok: true,
        sessionId: cleanId,
        sessionRef: `session:managed-agents:${cleanId}`,
        status: meta?.status || "unknown",
        appended: 0,
        origin: meta?.origin === "scout" ? "scout" : "external",
        alreadyAttached: true,
      };
    }
    const errText = refreshed.error ?? "Could not fetch Claude Managed Agents session.";
    const httpStatus = /\b404\b|not found/iu.test(errText)
      ? 404
      : /\b(401|403)\b|unauthorized|forbidden/iu.test(errText)
        ? 401
        : 502;
    return { ok: false, code: "attach_failed", error: errText, httpStatus };
  }
  const mirror = findManagedAgentsMirrorFiles(cleanId, options.mirrorRoot);
  const meta = mirror ? readManagedAgentsSessionMeta(mirror.metaPath) : null;
  return {
    ok: true,
    sessionId: cleanId,
    sessionRef: `session:managed-agents:${cleanId}`,
    status: refreshed.status || meta?.status || "idle",
    appended: refreshed.appended,
    origin: meta?.origin === "scout" ? "scout" : "external",
    alreadyAttached: Boolean(existing),
  };
}
