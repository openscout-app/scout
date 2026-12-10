import { createHash, randomUUID } from "node:crypto";
import { open, mkdir, writeFile } from "node:fs/promises";
import { homedir, platform, release, arch, totalmem, uptime } from "node:os";
import { basename, join } from "node:path";
import { createRequire } from "node:module";
import { constants } from "node:fs";
import { loadOpenScoutRuntimeBuildIdentity } from "./build-info.js";
import { detectCodingAgentHost } from "./coding-agent-host.js";
import {
  fileDistKeyStore,
  keychainDistKeyStore,
  resolveDistKey,
  secretServiceDistKeyStore,
  storeCommandRunner,
  type DistKeyStore,
} from "./dist-access.js";
import { loadOrCreateNodeIdentity, nodeKeyId, signNodePayload, type NodeIdentity } from "./node-identity.js";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";

const LOG_BYTES = 64 * 1024;
const JOURNAL_BYTES = 128 * 1024 * 1024;
export const MAX_REPORT_BYTES = 1024 * 1024;
export const MAX_REPORT_SCREENSHOTS = 4;
export const MAX_REPORT_SCREENSHOT_BYTES = 1_500_000;
export const MAX_REPORT_SCREENSHOTS_TOTAL_BYTES = 6_000_000;
export const MAX_REPORT_WITH_SCREENSHOTS_BYTES = 9_500_000;
export const FEEDBACK_SIGNATURE_DOMAIN = "openscout-feedback-v1";
const LOGS = ["base/broker.stderr.log", "base/broker.stdout.log", "broker/stderr.log", "probes/stderr.log", "base/edge.stderr.log", "base/pairing.stderr.log", "web/supervised-web.log"];
export type DiagnosticScreenshotMime = "image/png" | "image/jpeg" | "image/webp";
export type DiagnosticScreenshot = {
  filename: string;
  mimeType: DiagnosticScreenshotMime;
  sizeBytes: number;
  sha256: string;
  dataBase64: string;
};
export type DiagnosticSection = { id: string; title: string; entries: { label: string; value: string }[] };
export type DiagnosticReport = {
  id: string; timestamp: string;
  system: { os: string; osVersion: string; chip: string; memory: string };
  apps: Record<string, { running: boolean; pid?: number; version?: string }>;
  context: { source: string; userDescription: string; reportSections: DiagnosticSection[]; lastError?: string };
  logs: string[];
  screenshots?: DiagnosticScreenshot[];
};
export type DiagnosticReceipt = {
  id: string; status: "uploaded" | "saved"; localPath: string;
  screenshotCount?: number;
  error?: string;
};
/** Which Scout surface filed the report, so triage can tell an agent's MCP
 * note from an operator's CLI note without reading the body. */
export type DiagnosticClient = "cli" | "mcp" | "scoutbot" | "ios" | "macos" | "web";
/** Who filed it, when the filer is an agent rather than the operator. Every
 * field is optional and goes through the same redaction as the note. */
export type DiagnosticReporter = {
  agentId?: string; agentName?: string; harness?: string; project?: string; host?: string; sessionId?: string;
};
export type DiagnosticOptions = {
  message?: string; diagnostics?: boolean; localOnly?: boolean; version?: string;
  /** Keep the wire envelope, but omit host and collector details without diagnostics. */
  noteOnly?: boolean;
  /** Up to 4 local PNG, JPEG, or WebP screenshot paths to attach. */
  images?: string[];
  client?: DiagnosticClient; reporter?: DiagnosticReporter;
  supportDirectory?: string; controlHome?: string; endpoint?: string;
  /** Explicit Ed25519 host identity for request signing (pass null to disable signing). */
  nodeIdentity?: NodeIdentity | null;
  /** Explicit Scout auth bearer token from `scout auth login` (pass null to disable). */
  authToken?: string | null;
  fetch?: typeof fetch;
};

const MIME_EXTENSIONS: Record<DiagnosticScreenshotMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

/** Inspect file magic bytes; never trust extensions or caller-supplied MIME types. */
export function detectFeedbackImageMime(bytes: Uint8Array): DiagnosticScreenshotMime | null {
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function sanitizeScreenshotFilename(rawPath: string, mimeType: DiagnosticScreenshotMime, index: number): string {
  const base = basename(rawPath)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return base || `screenshot-${index + 1}.${MIME_EXTENSIONS[mimeType]}`;
}

async function readFeedbackScreenshots(imagePaths: readonly string[]): Promise<DiagnosticScreenshot[]> {
  const paths = imagePaths.map((entry) => entry.trim()).filter(Boolean);
  if (paths.length === 0) return [];
  if (paths.length > MAX_REPORT_SCREENSHOTS) {
    throw new Error(`At most ${MAX_REPORT_SCREENSHOTS} screenshots may be attached to a feedback report`);
  }
  const screenshots: DiagnosticScreenshot[] = [];
  let totalBytes = 0;
  for (let i = 0; i < paths.length; i += 1) {
    const imagePath = paths[i]!;
    const file = await open(imagePath, constants.O_RDONLY);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error(`Screenshot is not a regular file: ${basename(imagePath)}`);
      if (stat.size <= 0) throw new Error(`Screenshot file is empty: ${basename(imagePath)}`);
      if (stat.size > MAX_REPORT_SCREENSHOT_BYTES) {
        throw new Error(`Screenshot exceeds ${Math.round(MAX_REPORT_SCREENSHOT_BYTES / 100_000) / 10} MB limit: ${basename(imagePath)}`);
      }
      totalBytes += stat.size;
      if (totalBytes > MAX_REPORT_SCREENSHOTS_TOTAL_BYTES) {
        throw new Error(`Combined screenshots exceed ${Math.round(MAX_REPORT_SCREENSHOTS_TOTAL_BYTES / 1_000_000)} MB limit`);
      }
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const { bytesRead } = await file.read(bytes, offset, stat.size - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const view = bytes.subarray(0, offset);
      const mimeType = detectFeedbackImageMime(view);
      if (!mimeType) {
        throw new Error(`Unsupported screenshot format (PNG, JPEG, or WebP required): ${basename(imagePath)}`);
      }
      screenshots.push({
        filename: sanitizeScreenshotFilename(imagePath, mimeType, i),
        mimeType,
        sizeBytes: view.byteLength,
        sha256: createHash("sha256").update(view).digest("hex"),
        dataBase64: view.toString("base64"),
      });
    } finally {
      await file.close();
    }
  }
  return screenshots;
}

export function buildFeedbackSignatureHeaders(
  identity: NodeIdentity,
  body: string,
  nowMs: number = Date.now(),
): Record<string, string> {
  const timestamp = String(nowMs);
  const bodyHash = createHash("sha256").update(body, "utf8").digest("hex");
  const payload = `${FEEDBACK_SIGNATURE_DOMAIN}\n${timestamp}\n${bodyHash}`;
  return {
    "x-scout-node-key": nodeKeyId(identity.publicKey),
    "x-scout-node-public-key": identity.publicKey,
    "x-scout-timestamp": timestamp,
    "x-scout-signature": signNodePayload(identity, payload),
  };
}

/** The cloud list shows `context.source`; unlabelled callers keep the v1 string. */
/** The harness a report came from. OPENSCOUT_AGENT marks a Scout-managed
 *  agent, not which harness runs it, so look past it to the harness's own
 *  signal and fall back to "scout" only when nothing else matches. */
export function reporterHarness(env: Record<string, string | undefined>): string | undefined {
  const { OPENSCOUT_AGENT: _agent, OPENSCOUT_MANAGED_AGENT: _managed, ...harnessEnv } = env;
  return (detectCodingAgentHost(harnessEnv) ?? detectCodingAgentHost(env))?.harness;
}

export function diagnosticSource(client?: DiagnosticClient): string {
  return client ? `Scout ${client} v1` : "Scout diagnostics v1";
}

/** Applied to notes, errors and diagnostic output before either disk or network. */
export function redactDiagnosticText(text: string): string {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[REDACTED PRIVATE KEY]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "[REDACTED AUTH]")
    .replace(/\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-|osn_session_|osdist_|osmcp_|osbr_|hm_|hi_)[A-Za-z0-9_-]+/g, "[REDACTED TOKEN]")
    // Start only at a whole credential key, not every suffix of a long word.
    .replace(/(["']?)(?<![\w.-])(?=[\w.-]*(?:token|secret|password|credential|api[_-]?key|authorization|cookie))([\w.-]+)\1(\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, "$1$2$1$3[REDACTED]")
    .replace(/https?:\/\/[^\s<>"']+/g, (raw) => {
      try { const u = new URL(raw); u.username = ""; u.password = ""; u.search = ""; u.hash = ""; return u.toString(); } catch { return "[URL]"; }
    })
    .split(homedir()).join("~")
    .replace(/\/(?:Users|home)\/[^/\s"']+/g, "~");
}

async function readBounded(path: string, max: number, tail = false) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Not a regular file");
    const bytes = Buffer.alloc(Math.min(stat.size, max));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, tail ? Math.max(0, stat.size - max) : 0);
    let text = bytes.subarray(0, bytesRead).toString("utf8");
    if (tail && stat.size > max) text = text.slice(text.indexOf("\n") + 1);
    return { text, size: stat.size, truncated: stat.size > max, modifiedAt: stat.mtime.toISOString() };
  } finally { await file.close(); }
}

function shape(value: unknown): unknown {
  if (!value || typeof value !== "object") return typeof value;
  if (Array.isArray(value)) return { type: "array", length: value.length };
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, v]) => [key.slice(0, 100), v === null ? "null" : Array.isArray(v) ? "array" : typeof v]));
}

// Only diagnostic lines from Scout service logs. Never read harness logs or echo
// arbitrary stdout, request bodies, prompts, tool results or conversation text.
export function diagnosticLogLines(text: string): string[] {
  return text.split("\n").filter((line) =>
    !/prompt|message.?body|userDescription|tool.?result|transcript|payload\s*[:=]/i.test(line)
    && (/^\[broker\] sqlite projection unavailable/.test(line)
      || /^\[scout-perf\] slow api (GET|POST|PUT|DELETE) /.test(line)
      || /^\[openscout-runtime\] (mesh gate enforce: denied|peer .*agent snapshot exceeded)/.test(line)
      || /^\[scoutd[^\]]*\] .*?(failed|exit|restart|timeout)/i.test(line)
      || /^\[openscout\] system probe .*?(timed out|failed|fallback)/i.test(line)
      || /^(?:TypeError|ReferenceError|SyntaxError|TimeoutError|SQLiteError):/.test(line)
      || /^\s+at (?:\S+ \()?[^\n]+:\d+:\d+\)?$/.test(line))
  ).slice(-100).map((line) => redactDiagnosticText(line).slice(0, 800));
}

async function journalHealth(path: string): Promise<unknown> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    const deadline = Date.now() + 3000;
    const buffer = Buffer.alloc(64 * 1024);
    const decoder = new TextDecoder();
    let offset = 0, pending = "", lines = 0, malformed = 0, invalidNodes = 0;
    const examples: unknown[] = [];
    while (offset < Math.min(stat.size, JOURNAL_BYTES) && Date.now() < deadline) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, JOURNAL_BYTES - offset), offset);
      if (!bytesRead) break;
      offset += bytesRead;
      pending += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline); pending = pending.slice(newline + 1); lines++;
        try {
          const entry = JSON.parse(line);
          if (entry.kind === "node.upsert" && (!["id", "meshId", "name", "advertiseScope"].every((key) => typeof entry.node?.[key] === "string" && entry.node[key].trim()) || !Number.isFinite(entry.node?.registeredAt))) {
            invalidNodes++;
            if (examples.length < 10) examples.push({ line: lines, kind: entry.kind, shape: shape(entry.node) });
          }
        } catch { malformed++; }
      }
      // Bound an individual corrupt/huge record without retaining its body.
      if (pending.length > 2 * 1024 * 1024) return { size: stat.size, bytesScanned: offset, lines, malformed, invalidNodes, examples, incomplete: true, reason: "Oversized record" };
    }
    return { size: stat.size, bytesScanned: offset, lines, malformed, invalidNodes, examples, incomplete: offset < stat.size || pending.length > 0 };
  } finally { await file.close(); }
}

function databaseHealth(path: string): unknown {
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as typeof import("bun:sqlite");
  const db = new Database(path, { readonly: true, create: false });
  try {
    db.exec("PRAGMA busy_timeout = 100");
    const result: Record<string, unknown> = {};
    const queries: Record<string, string> = {
      recentDeliveryStates: "SELECT status, count(*) AS count FROM (SELECT status FROM deliveries ORDER BY created_at DESC LIMIT 1000) GROUP BY status",
      recentDeliveries: "SELECT id, message_id, invocation_id, status, transport, created_at FROM deliveries ORDER BY created_at DESC LIMIT 20",
      checkpoints: "SELECT projection_id, projection_version, barrier_id, updated_at FROM broker_journal_projection_checkpoints LIMIT 10",
      nodes: "SELECT id, name, last_seen_at FROM nodes ORDER BY last_seen_at DESC LIMIT 30",
      peers: "SELECT node_id, tier, revoked_at, last_seen_at FROM trusted_peers LIMIT 30",
    };
    for (const [key, sql] of Object.entries(queries)) {
      try { result[key] = db.query(sql).all(); } catch (e) { result[key] = String(e); }
    }
    return result;
  } finally { db.close(); }
}

export async function collectDiagnosticReport(options: DiagnosticOptions = {}): Promise<DiagnosticReport> {
  const paths = resolveOpenScoutSupportPaths();
  const support = options.supportDirectory ?? paths.supportDirectory;
  const control = options.controlHome ?? paths.controlHome;
  const sections: DiagnosticSection[] = [];
  const minimal = options.noteOnly && options.diagnostics === false;
  const report: DiagnosticReport = {
    id: randomUUID(), timestamp: new Date().toISOString(),
    system: minimal ? { os: "", osVersion: "", chip: "", memory: "" }
      : { os: platform(), osVersion: release(), chip: arch(), memory: String(totalmem()) },
    apps: minimal ? {} : { collector: { running: true, pid: process.pid, version: options.version ?? loadOpenScoutRuntimeBuildIdentity().version ?? undefined } },
    context: { source: diagnosticSource(options.client), userDescription: (options.message ?? "").slice(0, 8000), reportSections: sections }, logs: [],
  };
  const reporterEntries = Object.entries(minimal ? {} : options.reporter ?? {})
    .filter(([, value]) => typeof value === "string" && value.trim())
    .map(([label, value]) => ({ label, value: (value as string).trim().slice(0, 200) }));
  if (reporterEntries.length) sections.push({ id: "reporter", title: "Sender", entries: reporterEntries });
  if (options.diagnostics !== false) {
    const add = (id: string, data: unknown) => {
      const value = JSON.stringify(data);
      sections.push({ id, title: id, entries: [{ label: "Evidence", value: value.length > 16_000 ? value.slice(0, 16_000) + " [TRUNCATED]" : value }] });
    };
    add("collection", { collectorBuild: loadOpenScoutRuntimeBuildIdentity(), databaseNote: "Read-only persisted projection; may be stale when replay is degraded. Delivery counts sample the latest 1000 records.", hostUptimeSeconds: uptime(), logTailBytes: LOG_BYTES, logLinesPerSource: 100, journalByteLimit: JOURNAL_BYTES, journalTimeLimitMs: 3000, observedAt: report.timestamp });
    for (const name of LOGS) {
      try {
        const tail = await readBounded(join(support, "logs", name), LOG_BYTES, true);
        const lines = diagnosticLogLines(tail.text);
        add(name, { size: tail.size, modifiedAt: tail.modifiedAt, truncated: tail.truncated, includedLines: lines.length });
        report.logs.push(...lines.map((line) => `[${name}] ${line}`));
      } catch (e) { add(name, { unavailable: String(e) }); }
    }
    // State/config allowlists intentionally omit arbitrary metadata and credentials.
    for (const [name, keys] of [
      ["runtime/scoutd-state.json", ["version", "gitSha", "scoutdPid", "startedAtMs", "updatedAtMs", "basePid", "baseState", "probePid", "probeState", "restartCount", "probeRestartCount", "restartBackoffMs"]],
      ["settings.json", ["brokerPort", "webPort", "pairingPort", "defaultHarness", "meshEnabled"]],
    ] as const) {
      try {
        const file = await readBounded(join(support, name), 64 * 1024);
        const data = JSON.parse(file.text);
        if (name === "runtime/scoutd-state.json") {
          for (const [service, key] of [["scoutd", "scoutdPid"], ["base", "basePid"], ["probes", "probePid"]]) {
            const pid = data[key];
            if (Number.isInteger(pid) && pid > 0) {
              let running = false;
              try { process.kill(pid, 0); running = true; } catch { /* stale service state */ }
              report.apps[service] = { running, pid, version: typeof data.version === "string" ? data.version : undefined };
            }
          }
          add("runtime-build", data.runtimeBuild ? Object.fromEntries(Object.entries(data.runtimeBuild).filter(([k]) => ["version", "commit", "buildId", "packageName", "path"].includes(k))) : { unavailable: "No runtime build identity in state file" });
        }
        add(name, { modifiedAt: file.modifiedAt, fields: Object.fromEntries(keys.filter((k) => ["string", "number", "boolean"].includes(typeof data[k])).map((k) => [k, data[k]])), shape: shape(data) });
      } catch (e) { add(name, { unavailable: String(e) }); }
    }
    try { add("journal-health", await journalHealth(join(control, "broker-journal.jsonl"))); } catch (e) { add("journal-health", { unavailable: String(e) }); }
    try { add("database-health", databaseHealth(join(control, "control-plane.sqlite"))); } catch (e) { add("database-health", { unavailable: String(e) }); }
    report.context.lastError = [...report.logs].reverse().find((line) => /projection unavailable|Error:/.test(line));
  }
  // Redact string leaves without changing JSON syntax (sections contain serialized evidence).
  const clean = (value: unknown): unknown => typeof value === "string" ? redactDiagnosticText(value)
    : Array.isArray(value) ? value.map(clean)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)])) : value;
  const redacted = clean(report) as DiagnosticReport;
  // JSON escaping can expand a bounded text excerpt. Trim oldest log evidence
  // rather than lose the entire report when the final envelope is too large.
  if (Buffer.byteLength(JSON.stringify(redacted, null, 2)) > MAX_REPORT_BYTES) {
    redacted.context.reportSections.push({ id: "envelope-limit", title: "Collection limit", entries: [{ label: "Truncated", value: "Oldest included log lines removed to fit 1 MiB" }] });
    while (redacted.logs.length && Buffer.byteLength(JSON.stringify(redacted, null, 2)) > MAX_REPORT_BYTES) redacted.logs.splice(0, 25);
  }
  const screenshots = options.images?.length ? await readFeedbackScreenshots(options.images) : [];
  if (screenshots.length > 0) {
    redacted.screenshots = screenshots;
  }
  return redacted;
}

export async function submitDiagnosticReport(options: DiagnosticOptions = {}): Promise<DiagnosticReceipt> {
  const report = await collectDiagnosticReport(options);
  return submitPreparedDiagnosticReport(report, options);
}

function isTrustedFeedbackAuthEndpoint(endpoint: URL): boolean {
  const host = endpoint.hostname.toLowerCase();
  if (endpoint.protocol === "https:" && host === "api.openscout.app") return true;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

async function resolveFeedbackAuthToken(
  options: Pick<DiagnosticOptions, "supportDirectory" | "authToken">,
): Promise<string | null> {
  if (options.authToken === null) return null;
  if (typeof options.authToken === "string") return options.authToken.trim() || null;
  try {
    const stores: DistKeyStore[] = [];
    if (options.supportDirectory) {
      stores.push(fileDistKeyStore(options.supportDirectory));
    } else {
      const runner = storeCommandRunner({ timeoutMs: 3_000 });
      if (process.platform === "darwin") {
        stores.push(keychainDistKeyStore(runner));
      } else if (process.env.DBUS_SESSION_BUS_ADDRESS && (await runner("secret-tool", ["--version"])).status !== null) {
        stores.push(secretServiceDistKeyStore(runner));
      }
      stores.push(fileDistKeyStore(resolveOpenScoutSupportPaths().supportDirectory));
    }
    const resolved = await resolveDistKey(process.env, stores);
    return resolved?.key ?? null;
  } catch {
    return null;
  }
}

/** Send an already collected, redacted report without collecting more data.
 * A UI can minimize and preview a collector result, obtain consent, then send
 * those exact bytes. Never pass an untrusted request body as the report. */
export async function submitPreparedDiagnosticReport(
  report: DiagnosticReport,
  options: Pick<DiagnosticOptions, "supportDirectory" | "localOnly" | "endpoint" | "fetch" | "nodeIdentity" | "authToken"> = {},
): Promise<DiagnosticReceipt> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(report.id)) throw new Error("Invalid diagnostic report ID");
  const screenshotCount = report.screenshots?.length ?? 0;
  if (screenshotCount > MAX_REPORT_SCREENSHOTS) {
    throw new Error(`At most ${MAX_REPORT_SCREENSHOTS} screenshots may be attached to a feedback report`);
  }
  const body = JSON.stringify(report, null, 2);
  const maxBytes = screenshotCount > 0 ? MAX_REPORT_WITH_SCREENSHOTS_BYTES : MAX_REPORT_BYTES;
  if (Buffer.byteLength(body) > maxBytes) {
    throw new Error(screenshotCount > 0 ? "Diagnostic report with screenshots exceeds size limit" : "Diagnostic report exceeds 1 MiB limit");
  }
  const directory = join(options.supportDirectory ?? resolveOpenScoutSupportPaths().supportDirectory, "reports");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const localPath = join(directory, `${report.id}.json`);
  try {
    await writeFile(localPath, body, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Retry an offline submission using the identical private copy. A changed,
    // linked, public or foreign copy must never be silently overwritten.
    const file = await open(localPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)
        || (process.getuid && stat.uid !== process.getuid())
        || stat.size !== Buffer.byteLength(body) || await file.readFile("utf8") !== body)
        throw new Error("Saved diagnostic report does not match the prepared report");
    } finally { await file.close(); }
  }
  const saved: DiagnosticReceipt = {
    id: report.id,
    status: "saved",
    localPath,
    ...(screenshotCount > 0 ? { screenshotCount } : {}),
  };
  if (options.localOnly) return saved;
  try {
    const endpoint = new URL(options.endpoint ?? process.env.OPENSCOUT_FEEDBACK_REPORT_URL ?? "https://api.openscout.app/api/feedback");
    if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))) throw new Error("Report endpoint must use HTTPS (HTTP allowed on loopback only)");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (options.nodeIdentity !== null) {
      try {
        const identity = options.nodeIdentity ?? loadOrCreateNodeIdentity(options.supportDirectory);
        Object.assign(headers, buildFeedbackSignatureHeaders(identity, body));
      } catch {
        // Signing is best-effort for text-only reports; screenshot reports
        // will be rejected cleanly by the server if unsigned.
      }
    }
    if (isTrustedFeedbackAuthEndpoint(endpoint)) {
      const authToken = await resolveFeedbackAuthToken(options);
      if (authToken) {
        headers.authorization = `Bearer ${authToken}`;
      }
    }
    const response = await (options.fetch ?? fetch)(endpoint, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(screenshotCount > 0 ? 30_000 : 10_000),
      redirect: "error",
    });
    const payload = await response.json().catch(() => ({})) as { success?: boolean; id?: string; error?: string };
    if (!response.ok || payload.success !== true || payload.id !== report.id) {
      const detail = typeof payload.error === "string" && payload.error.trim() ? `: ${payload.error.trim()}` : "";
      throw new Error(`Report upload was not acknowledged (${response.status})${detail}`);
    }
    return { ...saved, status: "uploaded" };
  } catch (e) { return { ...saved, error: redactDiagnosticText(String(e)).slice(0, 500) }; }
}

export function formatDiagnosticReceipt(receipt: DiagnosticReceipt): string {
  const lines = [
    `${receipt.status === "uploaded" ? "Report uploaded" : "Report saved locally"}: ${receipt.id}`,
    `Local copy: ${receipt.localPath}`,
  ];
  if (receipt.screenshotCount && receipt.screenshotCount > 0) {
    lines.push(`Screenshots: ${receipt.screenshotCount}`);
  }
  if (receipt.error) {
    lines.push(`Upload failed: ${receipt.error}`);
  }
  return lines.join("\n");
}
