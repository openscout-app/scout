#!/usr/bin/env node
// Scout Radar for Claude: a read-only MCP server that shows which coding
// sessions on this machine need you and which are working.
//
// It works without the Scout runtime by reading session metadata files, and
// it reads the Scout runtime instead when one answers on this machine.
// It talks MCP over stdio itself, has no dependencies, writes nothing, keeps
// nothing between calls, starts no process and sends nothing anywhere.
//
// Without the runtime it reads, and only reads:
//   ~/.claude/sessions/*.json              Claude Code's per-process status (never the *.key files)
//   <session folder>/.git/HEAD             the branch of each live Claude Code session
//   ~/.claude/projects/*/                  file names and modification times only; no file is opened
//   ~/.codex/session_index.jsonl           Codex thread ids, names and update times
//   ~/.codex/sessions/YYYY/MM/DD/*.jsonl   the first line of the last 2 days' files, capped at 64 KiB;
//                                          keeps id, cwd, git branch, originator and parent thread only
// CLAUDE_CONFIG_DIR and CODEX_HOME are honoured.
//
// With the runtime it calls, on 127.0.0.1 only: GET /health, then
// GET /v1/observed-sessions/radar or /v1/observed-sessions/brief.

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "0.1.0";
const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
// Read at call time, so the folders follow the environment the call runs in.
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR?.trim() || join(HOME, ".claude");
const codexDir = () => process.env.CODEX_HOME?.trim() || join(HOME, ".codex");
const RADAR_URI = "ui://scout/radar.html";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const FIRST_LINE_CAP = 64 * 1024;
const INDEX_CAP = 4 * 1024 * 1024;
const PROBE_MS = 300;
const READ_MS = 3_000;
const INSTALL = "bun add -g @openscout/scout && scout setup";

// ---------------------------------------------------------------- small helpers

function text(value, max = 200) {
  if (typeof value !== "string") return null;
  const line = value.replace(/\s+/gu, " ").trim();
  if (!line) return null;
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

function readJson(path, cap = 256 * 1024) {
  try {
    const size = statSync(path).size;
    if (size > cap) return null;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function firstLine(path, cap = FIRST_LINE_CAP) {
  let fd;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(cap);
    const read = readSync(fd, buffer, 0, cap, 0);
    const chunk = buffer.subarray(0, read).toString("utf8");
    const end = chunk.indexOf("\n");
    return end === -1 ? (read < cap ? chunk : null) : chunk.slice(0, end);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The last `cap` bytes of a file; a line cut at the start is dropped. */
function tail(path, cap) {
  const size = statSync(path).size;
  if (size <= cap) return readFileSync(path, "utf8");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(cap);
    const read = readSync(fd, buffer, 0, cap, size - cap);
    const chunk = buffer.subarray(0, read).toString("utf8");
    return chunk.slice(chunk.indexOf("\n") + 1);
  } finally {
    closeSync(fd);
  }
}

function list(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function mtime(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function time(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** The branch of a git checkout, from `.git/HEAD` (or a worktree's gitdir). */
function branchOf(cwd) {
  if (typeof cwd !== "string" || !cwd.startsWith("/")) return null;
  let gitDir = join(cwd, ".git");
  try {
    if (statSync(gitDir).isFile()) {
      const pointer = readFileSync(gitDir, "utf8").match(/^gitdir:\s*(.+)$/mu)?.[1]?.trim();
      if (!pointer) return null;
      gitDir = resolve(cwd, pointer);
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/u)?.[1];
    return text(ref ?? (head ? `detached ${head.slice(0, 7)}` : null), 80);
  } catch {
    return null;
  }
}

function ageText(ms, now) {
  if (!ms) return null;
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

function sinceMs(value) {
  const match = typeof value === "string" ? value.trim().match(/^(\d{1,4})([mhd])$/u) : null;
  if (!match) return 2 * HOUR;
  const n = Number(match[1]);
  return n * (match[2] === "m" ? MINUTE : match[2] === "h" ? HOUR : DAY);
}

// ---------------------------------------------------------------- the sweep

function claudeSessions(now) {
  const rows = [];
  let open = 0;
  const seen = new Set();
  for (const entry of list(join(claudeDir(), "sessions"))) {
    // Status files are named <pid>.json. Sibling <pid>.<hash>.key files are never read.
    if (!entry.isFile() || !/^\d+\.json$/u.test(entry.name)) continue;
    const record = readJson(join(claudeDir(), "sessions", entry.name), 64 * 1024);
    if (!record || typeof record !== "object") continue;
    const sessionId = text(record.sessionId, 120);
    const status = typeof record.status === "string" ? record.status : null;
    const updated = time(record.statusUpdatedAt) ?? time(record.updatedAt);
    if (!sessionId || !status || seen.has(sessionId)) continue;
    if (!updated || now - updated > DAY) continue;
    if (!alive(Number(record.pid))) continue;
    seen.add(sessionId);
    if (status === "idle" || status === "shell") {
      open += 1;
      continue;
    }
    const state = status === "waiting" ? "waiting_for_approval" : status === "busy" ? "working" : null;
    if (!state) continue;
    const cwd = typeof record.cwd === "string" ? record.cwd : null;
    const name = text(record.name, 120);
    rows.push(row("claude", sessionId, state, updated, now, {
      title: name,
      cwd,
      branch: branchOf(cwd),
    }));
    rows.push(...claudeSubagents(sessionId, cwd, name, now));
  }
  return { rows, open, live: seen };
}

/** Subagent files of a live Claude Code session, by name and time only. */
function claudeSubagents(sessionId, cwd, parentName, now) {
  if (!cwd) return [];
  const project = join(claudeDir(), "projects", cwd.replace(/[^A-Za-z0-9]/gu, "-"));
  const out = [];
  for (const entry of list(join(project, sessionId, "subagents"))) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const changed = mtime(join(project, sessionId, "subagents", entry.name));
    if (!changed || now - changed > 10 * MINUTE) continue;
    out.push(row("claude", entry.name.replace(/\.jsonl$/u, ""), "unknown", changed, now, {
      title: parentName ? `Subagent of ${parentName}` : "Subagent",
      cwd,
      parentSessionId: sessionId,
    }));
  }
  return out.slice(0, 5);
}

/** Claude Code sessions updated in the window whose process is gone, counted per project. */
function claudeRecent(live, windowMs, now) {
  let count = 0;
  for (const project of list(join(claudeDir(), "projects"))) {
    if (!project.isDirectory()) continue;
    for (const entry of list(join(claudeDir(), "projects", project.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const id = entry.name.slice(0, -6);
      if (live.has(id)) continue;
      if (now - mtime(join(claudeDir(), "projects", project.name, entry.name)) <= windowMs) count += 1;
    }
  }
  return count;
}

function codexIndex() {
  const path = join(codexDir(), "session_index.jsonl");
  const byId = new Map();
  try {
    for (const line of tail(path, INDEX_CAP).split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        const id = text(entry.id, 120);
        if (id) byId.set(id, { name: text(entry.thread_name, 120), updated: time(entry.updated_at) });
      } catch {
        // A torn line is skipped.
      }
    }
  } catch {
    // No Codex index on this machine.
  }
  return byId;
}

/** id, cwd, branch, originator and parent thread from each recent rollout's first line. */
function codexRollouts(now) {
  const out = new Map();
  for (let back = 0; back < 2; back += 1) {
    const day = new Date(now - back * DAY);
    const dir = join(codexDir(), "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
    for (const entry of list(dir)) {
      if (!entry.isFile() || !entry.name.startsWith("rollout-") || !entry.name.endsWith(".jsonl")) continue;
      const path = join(dir, entry.name);
      const line = firstLine(path);
      if (!line) continue;
      let meta;
      try {
        const record = JSON.parse(line);
        meta = record?.type === "session_meta" ? record.payload : null;
      } catch {
        meta = null;
      }
      const id = text(meta?.id, 120);
      if (!id) continue;
      // Codex's automatic Guardian reviews are not sessions anyone started; Scout skips them too.
      const sub = meta.source?.subagent ?? meta.source?.sub_agent;
      if (meta.thread_source === "guardian_review" || sub?.other === "guardian") {
        out.set(id, { skip: true });
        continue;
      }
      const spawn = meta.source?.subagent?.thread_spawn ?? meta.source?.sub_agent?.thread_spawn ?? meta.source?.subagent ?? null;
      out.set(id, {
        cwd: typeof meta.cwd === "string" ? meta.cwd : null,
        branch: text(meta.git?.branch, 80),
        originator: text(meta.originator, 60),
        parent: text(meta.parent_thread_id ?? spawn?.parent_thread_id, 120),
        changed: mtime(path),
      });
    }
  }
  return out;
}

function codexSessions(windowMs, now) {
  const index = codexIndex();
  const rollouts = codexRollouts(now);
  const rows = [];
  for (const [id, entry] of index) {
    const rollout = rollouts.get(id);
    if (rollout?.skip) continue;
    const updated = Math.max(entry.updated ?? 0, rollout?.changed ?? 0);
    if (!updated || now - updated > windowMs) continue;
    rows.push(row("codex", id, "unknown", updated, now, {
      title: entry.name,
      cwd: rollout?.cwd ?? null,
      branch: rollout?.branch ?? null,
      parentSessionId: rollout?.parent ?? null,
    }));
  }
  rows.sort((a, b) => b.activity.lastActivityAt - a.activity.lastActivityAt);
  return rows.slice(0, 20);
}

function row(harness, id, state, at, now, extra) {
  const cwd = extra.cwd ?? null;
  return {
    identity: { nodeId: "local", harness, nativeSessionId: id },
    links: [],
    title: extra.title ?? null,
    cwd,
    repoName: cwd ? basename(cwd) : null,
    branch: extra.branch ?? null,
    activity: { state, lastActivityAt: at, ageSeconds: Math.max(0, Math.round((now - at) / 1000)), activeTool: null },
    headline: extra.title ?? null,
    changedFileCount: 0,
    hasBlocker: state === "waiting_for_approval",
    parentSessionId: extra.parentSessionId ?? null,
  };
}

const SWEEP_READ = "Read on this machine without the Scout runtime: Claude Code's session status files, each session's .git/HEAD, file names and times under ~/.claude/projects, Codex's session index and the first line of recent Codex session files. No transcript was opened.";

export function sweep({ since, project, activeOnly, limit } = {}, now = Date.now()) {
  const windowMs = sinceMs(since);
  const claude = claudeSessions(now);
  let sessions = [...claude.rows, ...codexSessions(windowMs, now)];
  if (project) sessions = sessions.filter((s) => s.cwd && (s.cwd === project || basename(s.cwd) === project || s.cwd.startsWith(`${project}/`)));
  if (activeOnly) sessions = sessions.filter((s) => s.activity.state === "working" || s.activity.state === "waiting_for_approval");
  const order = { waiting_for_approval: 0, working: 1, unknown: 2 };
  sessions.sort((a, b) => order[a.activity.state] - order[b.activity.state] || b.activity.lastActivityAt - a.activity.lastActivityAt);
  const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 25;
  const radar = {
    schema: "scout.session-radar/v1",
    nodeId: "local",
    scannedAt: now,
    availability: "available",
    totalMatched: sessions.length,
    truncated: sessions.length > cap,
    sessions: sessions.slice(0, cap),
  };
  return { radar, open: claude.open, recentClaude: claudeRecent(claude.live, windowMs, now) };
}

// ---------------------------------------------------------------- the text

function line(s, now, agents = new Set()) {
  const name = s.identity.harness === "claude" ? "Claude Code" : s.identity.harness === "codex" ? "Codex" : s.identity.harness;
  // An agent handle that names only this session stands in for it, as in "tlm (Codex)".
  const agent = (s.links ?? []).find((link) => link.kind === "agent" && agents.has(link.id));
  const harness = agent ? `${agent.id} (${name})` : name;
  const where = s.repoName ? (s.branch ? `${s.repoName}@${s.branch}` : s.repoName) : null;
  const title = text(s.headline ?? s.title, 100) ?? (s.parentSessionId ? "Subagent" : "Untitled session");
  const parts = [harness, where, ageText(s.activity.lastActivityAt, now), s.parentSessionId ? "subagent" : null].filter(Boolean);
  return `  ${title} — ${parts.join(" · ")}`;
}

export function sweepText(result, now = Date.now()) {
  const { radar, open, recentClaude } = result;
  const need = radar.sessions.filter((s) => s.activity.state === "waiting_for_approval");
  const work = radar.sessions.filter((s) => s.activity.state === "working");
  const recent = radar.sessions.filter((s) => s.activity.state === "unknown");
  const clock = new Date(now).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const out = [`Scout Radar · this machine · ${clock} · without the Scout runtime`];
  if (need.length) out.push("", `Needs you (${need.length})`, ...need.map((s) => line(s, now)));
  if (work.length) out.push("", `Working (${work.length})`, ...work.map((s) => line(s, now)));
  if (recent.length) out.push("", `Recently updated (${recent.length})`, ...recent.map((s) => line(s, now)));
  if (!need.length && !work.length && !recent.length) out.push("", "Nothing needs you, and no session is working.");
  const also = [];
  if (open) also.push(`${open} idle Claude Code session${open === 1 ? "" : "s"} open`);
  if (recentClaude) also.push(`${recentClaude} other Claude Code session${recentClaude === 1 ? "" : "s"} updated in the window`);
  if (radar.truncated) also.push(`${radar.totalMatched - radar.sessions.length} more not shown`);
  if (also.length) out.push("", `Also: ${also.join("; ")}.`);
  out.push(
    "",
    SWEEP_READ,
    "The names, folders and branches above are now part of this conversation.",
    "The Scout runtime adds what each session waits for, its goal and changed files, other harnesses and machines, and session_peek. To set it up, ask \"set up Scout\".",
  );
  return out.join("\n");
}

function runtimeText(radar, now = Date.now()) {
  const groups = [
    ["Needs you", (s) => s.activity.state === "waiting_for_approval"],
    ["Working", (s) => s.activity.state === "working"],
    ["Errored", (s) => s.activity.state === "errored"],
    ["Idle", (s) => s.activity.state === "idle" || s.activity.state === "unknown"],
  ];
  const out = [`Scout Radar · ${radar.nodeId}`];
  const counts = new Map();
  for (const s of radar.sessions) {
    for (const link of s.links ?? []) if (link.kind === "agent") counts.set(link.id, (counts.get(link.id) ?? 0) + 1);
  }
  const agents = new Set([...counts].filter(([, n]) => n === 1).map(([id]) => id));
  for (const [label, test] of groups) {
    const rows = radar.sessions.filter(test);
    if (!rows.length) continue;
    out.push("", `${label} (${rows.length})`);
    for (const s of rows) {
      out.push(line(s, now, agents));
      const ask = label === "Needs you" ? text(s.blockers?.[0], 200) : null;
      if (ask) out.push(`    waiting for: ${ask}`);
      out.push(`    ref: ${s.identity.nodeId}/${s.identity.harness}/${s.identity.nativeSessionId}`);
    }
  }
  if (!radar.sessions.length) out.push("", "No sessions in this window. Nothing needs you.");
  if (radar.truncated) out.push("", `Showing ${radar.sessions.length} of ${radar.totalMatched} sessions.`);
  if (radar.sessions.length) out.push("", "Pass a ref to session_peek for a read-only brief.");
  return out.join("\n");
}

// ---------------------------------------------------------------- the runtime

/** The runtime's address: loopback only, so a stray setting never sends a read elsewhere. */
export function runtimeBase(env = process.env) {
  const raw = env.OPENSCOUT_BROKER_URL?.trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return url.origin;
    } catch {
      // Fall through to the default.
    }
  }
  return "http://127.0.0.1:43110";
}

async function get(base, path, ms) {
  const response = await fetch(`${base}${path}`, { redirect: "manual", signal: AbortSignal.timeout(ms) });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

/** answered, unavailable (no runtime), refused (it said no) or failed (it answered with an error). */
async function runtimeRead(path) {
  const base = runtimeBase();
  try {
    const health = await get(base, "/health", PROBE_MS);
    if (health.status !== 200) return { outcome: "unavailable" };
  } catch {
    return { outcome: "unavailable" };
  }
  try {
    const read = await get(base, path, READ_MS);
    if (read.status === 200 && read.body && typeof read.body === "object") return { outcome: "answered", body: read.body };
    const why = text(read.body?.hint ?? read.body?.error ?? `HTTP ${read.status}`, 240);
    return { outcome: read.status === 401 || read.status === 403 ? "refused" : "failed", why };
  } catch {
    return { outcome: "unavailable" };
  }
}

function radarQuery({ project, activeOnly, since, all, limit }) {
  const params = new URLSearchParams();
  if (project) params.set("project", String(project));
  if (activeOnly) params.set("activeOnly", "true");
  if (all) params.set("all", "true");
  else if (since) params.set("maxAgeSeconds", String(Math.round(sinceMs(since) / 1000)));
  if (limit) params.set("limit", String(limit));
  const query = params.toString();
  return `/v1/observed-sessions/radar${query ? `?${query}` : ""}`;
}

// ---------------------------------------------------------------- tools

const BUILD = { "openscout/build": { channel: "live", version: VERSION } };

function error(message) {
  return { isError: true, content: [{ type: "text", text: message }], _meta: { ...BUILD } };
}

async function sessionRadar(args = {}) {
  if (args.allHosts || args.on) {
    return error("Scout Radar for Claude reads this machine only. Other machines need the full Scout tools: run `scout mcp install --host claude-code` after setting up Scout.");
  }
  const read = await runtimeRead(radarQuery(args));
  if (read.outcome === "answered" && read.body?.schema === "scout.session-radar/v1" && Array.isArray(read.body.sessions)) {
    const web = process.env.OPENSCOUT_WEB_PUBLIC_ORIGIN?.trim() || "http://127.0.0.1:43120";
    return {
      content: [{ type: "text", text: runtimeText(read.body) }],
      structuredContent: read.body,
      _meta: { ...BUILD, "openscout/web": web },
    };
  }
  if (read.outcome === "refused") {
    return error(`The Scout runtime on this machine refused the radar read: ${read.why ?? "no reason given"}. Run \`scout doctor\` to see why.`);
  }
  const result = sweep(args);
  const note = read.outcome === "failed" ? `The Scout runtime answered with an error (${read.why}), so this is the file sweep.\n\n` : "";
  return {
    content: [{ type: "text", text: note + sweepText(result) }],
    structuredContent: result.radar,
    _meta: { ...BUILD, "openscout/sweep": { read: SWEEP_READ, open: result.open } },
  };
}

async function sessionPeek(args = {}) {
  const ref = text(args.ref, 1024);
  if (!ref) return error("Pass the ref of a session from session_radar.");
  const read = await runtimeRead(`/v1/observed-sessions/brief?${new URLSearchParams({ ref })}`);
  if (read.outcome === "answered" && read.body?.schema === "scout.session-brief/v1") {
    return { content: [{ type: "text", text: briefText(read.body) }], structuredContent: read.body, _meta: { ...BUILD } };
  }
  if (read.outcome === "refused") return error(`The Scout runtime refused to read ${ref}: ${read.why ?? "no reason given"}.`);
  if (read.outcome === "failed") return error(`Scout could not read ${ref}: ${read.why ?? "no reason given"}.`);
  return {
    ...error(`session_peek needs the Scout runtime, and it isn't running on this machine. Install it once, then start it:\n  ${INSTALL}`),
    _meta: { ...BUILD, "openscout/runtime": "unavailable" },
  };
}

function briefText(brief) {
  const out = [text(brief.title, 140) ?? text(brief.goal, 140) ?? "Session"];
  const where = brief.workspace?.repoName ? `${brief.workspace.repoName}${brief.workspace.branch ? `@${brief.workspace.branch}` : ""}` : null;
  out.push(`  ${[brief.identity?.harness, where, brief.activity?.state].filter(Boolean).join(" · ")}`);
  if (brief.goal) out.push(`Goal: ${text(brief.goal, 280)}`);
  if (brief.activity?.state === "waiting_for_approval" && brief.blockers?.[0]) out.push(`Waiting for: ${text(brief.blockers[0], 240)}`);
  if (brief.latestIntent) out.push(`Doing: ${text(brief.latestIntent, 280)}`);
  for (const step of (brief.recentActions ?? []).slice(-3)) out.push(`  ${step.status ?? ""} ${text(`${step.tool ?? ""} ${step.target ?? ""}`, 160) ?? ""}`.trimEnd());
  return out.join("\n");
}

const RADAR_INPUT = {
  type: "object",
  properties: {
    on: { type: "string", description: "Another machine. Not supported here: needs the full Scout tools." },
    allHosts: { type: "boolean", description: "All machines. Not supported here: needs the full Scout tools." },
    project: { type: "string", description: "Repo path or folder name filter." },
    activeOnly: { type: "boolean", description: "Only sessions that are working or need you." },
    since: { type: "string", description: "Window, such as 30m, 2h (default), 24h or 7d." },
    all: { type: "boolean", description: "No window (runtime only)." },
    limit: { type: "integer", minimum: 1, maximum: 100, description: "Most sessions to return (default 25)." },
  },
  additionalProperties: false,
};
const PEEK_INPUT = {
  type: "object",
  properties: { ref: { type: "string", description: "A session ref from session_radar." } },
  required: ["ref"],
  additionalProperties: false,
};
const READ_ONLY = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false };

const TOOLS = [
  {
    name: "session_radar",
    title: "Scout Radar",
    description: "Show which coding sessions on this machine need you and which are working (Claude Code and Codex). Works without the Scout runtime by reading session metadata; reads the Scout runtime when it runs. Read-only.",
    inputSchema: RADAR_INPUT,
    annotations: READ_ONLY,
    _meta: { ui: { resourceUri: RADAR_URI } },
    run: sessionRadar,
  },
  {
    name: "session_peek",
    title: "Peek at a session",
    description: "Read a short, redacted brief of one session from session_radar: goal, what it waits for, last steps. Needs the Scout runtime. Read-only.",
    inputSchema: PEEK_INPUT,
    annotations: READ_ONLY,
    _meta: { ui: { resourceUri: RADAR_URI } },
    run: sessionPeek,
  },
  // The Radar page calls these two itself, to try again and to peek at a selected row.
  {
    name: "scout_radar_snapshot",
    title: "Radar snapshot (page)",
    description: "Used by the Radar page.",
    inputSchema: { type: "object", properties: { mode: { type: "string" }, on: { type: "string" }, limit: { type: "integer" } } },
    annotations: READ_ONLY,
    _meta: { ui: { visibility: ["app"] } },
    run: (args = {}) => sessionRadar({ limit: args.limit }),
  },
  {
    name: "scout_session_peek",
    title: "Session peek (page)",
    description: "Used by the Radar page.",
    inputSchema: { type: "object", properties: { ref: { type: "string" }, on: { type: "string" } }, required: ["ref"] },
    annotations: READ_ONLY,
    _meta: { ui: { visibility: ["app"] } },
    run: (args = {}) => sessionPeek({ ref: args.ref }),
  },
];

// ---------------------------------------------------------------- MCP over stdio

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handle(message) {
  const { id, method, params } = message;
  const reply = (result) => id !== undefined && send({ jsonrpc: "2.0", id, result });
  const fail = (code, msg) => id !== undefined && send({ jsonrpc: "2.0", id, error: { code, message: msg } });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "scout-radar", title: "Scout Radar", version: VERSION },
        instructions: "Use session_radar to see which coding sessions on this machine need the user and which are working. If a server named scout also offers session_radar, prefer that one.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ run, ...tool }) => tool) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${params?.name}`);
      try {
        return reply(await tool.run(params?.arguments ?? {}));
      } catch (err) {
        return reply(error(`Scout Radar failed: ${text(String(err?.message ?? err), 240)}`));
      }
    }
    case "resources/list":
      return reply({ resources: [{ uri: RADAR_URI, name: "Scout Radar", mimeType: "text/html;profile=mcp-app" }] });
    case "resources/read": {
      if (params?.uri !== RADAR_URI) return fail(-32602, `Unknown resource: ${params?.uri}`);
      // The built plugin carries the page next to this file; a Scout checkout has it in the CLI package.
      const page = [join(HERE, "radar.html"), join(HERE, "../../../packages/cli/src/mcp/apps/html/radar.html")].find((path) => existsSync(path));
      if (!page) return fail(-32603, "The Radar page is missing from this plugin. Run scripts/build-radar-plugin.ts.");
      return reply({
        contents: [{ uri: RADAR_URI, mimeType: "text/html;profile=mcp-app", text: readFileSync(page, "utf8"), _meta: { ui: { prefersBorder: false } } }],
      });
    }
    default:
      if (method?.startsWith("notifications/")) return undefined;
      return fail(-32601, `Method not found: ${method}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const raw = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!raw) continue;
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      void handle(message);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
