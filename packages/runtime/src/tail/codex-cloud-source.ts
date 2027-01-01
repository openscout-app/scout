/**
 * OpenAI Codex Cloud tasks, read from the Scout Hub mirror that
 * CodexCloudPuller writes (see ../hub/codex-cloud.ts). Each task is a JSONL
 * file of normalized cloud events beside a `.session.json` sidecar holding its
 * title, status, environment, and diff stats.
 */

import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { projectCodexAssistantText } from "@openscout/agent-sessions/adapters/codex/host-metadata";
import { discoveryDirectoryEntries } from "./discovery-directory.js";
import { resolveCodexCloudMirrorRoot, type CodexCloudSessionMeta } from "../hub/state.js";
import {
  resolveTailDiscoveryCutoffMs,
  resolveTailDiscoveryLimit,
  TAIL_SHALLOW_DISCOVERY_WINDOW_MS,
} from "./lifecycle-policy.js";
import type {
  DiscoveredProcess,
  DiscoveredTranscript,
  TailContext,
  TailDiscoveryScope,
  TailEvent,
  TailEventKind,
  TranscriptSource,
} from "./types.js";

const SOURCE_NAME = "codex-cloud";
const MAX_SUMMARY_LEN = 200;
const CODEX_CLOUD_DEEP_WINDOW_MS = 7 * TAIL_SHALLOW_DISCOVERY_WINDOW_MS;

function mirrorRoot(): string | null {
  const explicit = process.env.OPENSCOUT_HUB_CODEX_CLOUD_MIRROR_ROOT?.trim();
  if (explicit) return explicit;
  if (process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT?.trim()) return null;
  return resolveCodexCloudMirrorRoot();
}

function clip(text: string): string {
  const one = text.replace(/\s+/gu, " ").trim();
  return one.length > MAX_SUMMARY_LEN ? `${one.slice(0, MAX_SUMMARY_LEN - 1)}…` : one;
}

function readMeta(eventsPath: string): CodexCloudSessionMeta | null {
  try {
    return JSON.parse(readFileSync(eventsPath.replace(/\.jsonl$/u, ".session.json"), "utf8")) as CodexCloudSessionMeta;
  } catch {
    return null;
  }
}

function statusFor(meta: CodexCloudSessionMeta | null): DiscoveredTranscript["status"] {
  if (!meta) return null;
  const lower = meta.status.trim().toLowerCase();
  if (lower === "in_progress" || lower === "running" || lower === "pending" || lower === "queued") return "busy";
  if (lower === "idle" || lower === "ready" || lower === "completed" || lower === "done" || lower === "applied" || lower === "failed" || lower === "error") return "idle";
  return null;
}

function transcriptFor(path: string, mtimeMs: number, size: number): DiscoveredTranscript {
  const meta = readMeta(path);
  const label = basename(dirname(path));
  const sessionId = basename(path, ".jsonl");
  const updatedAt = meta ? Date.parse(meta.updatedAt) : Number.NaN;
  return {
    source: SOURCE_NAME,
    transcriptPath: path,
    sessionId,
    cwd: null,
    project: meta?.environmentLabel || meta?.environmentId || label,
    title: meta?.title ?? null,
    agentName: "Codex Cloud",
    status: statusFor(meta),
    statusUpdatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
    harness: "unattributed",
    lastEventAt: Number.isFinite(updatedAt) ? updatedAt : null,
    mtimeMs,
    size,
  };
}

function listMirrorFiles(root: string): Array<{ path: string; mtimeMs: number; size: number }> {
  const found: Array<{ path: string; mtimeMs: number; size: number }> = [];
  const labels = discoveryDirectoryEntries(root);
  for (const label of labels) {
    let names: string[] = [];
    try { names = discoveryDirectoryEntries(join(root, label)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") continue;
      throw error;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(root, label, name);
      try {
        const stats = statSync(path);
        if (stats.isFile()) found.push({ path, mtimeMs: stats.mtimeMs, size: stats.size });
      } catch { /* removed while listing */ }
    }
  }
  return found;
}

function discoverCodexCloudTranscripts(scope: TailDiscoveryScope): DiscoveredTranscript[] {
  const root = mirrorRoot();
  if (!root) return [];
  const cutoff = resolveTailDiscoveryCutoffMs(scope, {
    defaults: { deep: CODEX_CLOUD_DEEP_WINDOW_MS },
  });
  return listMirrorFiles(root)
    .filter((file) => file.mtimeMs >= cutoff)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, resolveTailDiscoveryLimit(scope))
    .map((file) => transcriptFor(file.path, file.mtimeMs, file.size));
}

function findCodexCloudTranscript(sessionRef: string): DiscoveredTranscript | null {
  const root = mirrorRoot();
  const ref = sessionRef.trim();
  if (!root || !ref || ref.includes("/") || ref.includes("..")) return null;
  for (const file of listMirrorFiles(root)) {
    if (basename(file.path, ".jsonl") === ref) return transcriptFor(file.path, file.mtimeMs, file.size);
  }
  return null;
}

function parseCodexCloudLine(line: string, ctx: TailContext): TailEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = typeof record.type === "string" ? record.type : "";
  const ts = typeof record.created_at === "string" ? Date.parse(record.created_at) : Number.NaN;
  const sessionId = ctx.transcript.sessionId ?? basename(ctx.transcript.transcriptPath, ".jsonl");
  const eventTs = Number.isFinite(ts) ? ts : Date.now();
  const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : `${sessionId}:${type}:${eventTs}`;
  const base = {
    id,
    ts: eventTs,
    source: SOURCE_NAME,
    sessionId,
    pid: ctx.process.pid,
    parentPid: ctx.process.ppid || null,
    project: ctx.transcript.project,
    cwd: "",
    harness: ctx.process.harness,
    raw: record,
  };

  if (type === "user.message") {
    const text = typeof record.text === "string" ? record.text : "";
    return {
      ...base,
      kind: "prompt" as TailEventKind,
      summary: clip(text || "Codex Cloud task"),
    };
  }

  if (type === "task.status") {
    const status = typeof record.status === "string" ? record.status : "updated";
    const summary = typeof record.summary === "string" ? projectCodexAssistantText(record.summary).text : "";
    const kind: TailEventKind = status === "ready" || status === "completed" || status === "done"
      ? "assistant"
      : "system";
    return {
      ...base,
      kind,
      summary: clip(summary || `Codex Cloud status: ${status}`),
    };
  }

  if (type === "item.completed" && record.item && typeof record.item === "object") {
    const item = record.item as Record<string, unknown>;
    if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
      const { text } = projectCodexAssistantText(item.text);
      return text ? { ...base, kind: "assistant", summary: clip(text) } : null;
    }
    if (item.type === "command_execution") {
      const cmd = typeof item.command === "string" ? item.command : "shell";
      return {
        ...base,
        kind: "tool_result" as TailEventKind,
        summary: clip(`$ ${cmd}`),
      };
    }
  }

  if (type === "task.diff") {
    const bytes = typeof record.bytes === "number" ? record.bytes : 0;
    return {
      ...base,
      kind: "tool_result" as TailEventKind,
      summary: bytes > 0 ? `Cloud diff ready (${bytes} bytes)` : "Cloud diff updated",
    };
  }

  return null;
}

export const CodexCloudSource: TranscriptSource = {
  name: SOURCE_NAME,
  discoverProcesses(): DiscoveredProcess[] {
    return [];
  },
  discoverTranscripts(_processes: DiscoveredProcess[], scope: TailDiscoveryScope = "shallow"): DiscoveredTranscript[] {
    return discoverCodexCloudTranscripts(scope);
  },
  parseLine(line: string, ctx: TailContext): TailEvent | null {
    return parseCodexCloudLine(line, ctx);
  },
  findTranscript(sessionRef: string): DiscoveredTranscript | null {
    return findCodexCloudTranscript(sessionRef);
  },
};
