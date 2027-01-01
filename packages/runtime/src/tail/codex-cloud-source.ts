/**
 * OpenAI Codex Cloud tasks, read from the Scout Hub mirror that
 * CodexCloudPuller writes (see ../hub/codex-cloud.ts). Each task is a JSONL
 * file of normalized cloud events beside a `.session.json` sidecar holding its
 * title, status, environment, and diff stats.
 */

import { clip } from "./tool-format.js";
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

import { mirrorDiscovery } from "./transcript-files.js";
import { resolveCodexCloudMirrorRoot, type CodexCloudSessionMeta } from "../hub/state.js";
import type {
  DiscoveredTranscript,
  TailContext,
  TailEvent,
  TailEventKind,
  TranscriptSource,
} from "./types.js";

const SOURCE_NAME = "codex-cloud";

function mirrorRoot(): string | null {
  const explicit = process.env.OPENSCOUT_HUB_CODEX_CLOUD_MIRROR_ROOT?.trim();
  if (explicit) return explicit;
  if (process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT?.trim()) return null;
  return resolveCodexCloudMirrorRoot();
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
    const summary = typeof record.summary === "string" && record.summary.trim()
      ? record.summary.trim()
      : `Codex Cloud status: ${status}`;
    const kind: TailEventKind = status === "ready" || status === "completed" || status === "done"
      ? "assistant"
      : "system";
    return {
      ...base,
      kind,
      summary: clip(summary),
    };
  }

  if (type === "item.completed" && record.item && typeof record.item === "object") {
    const item = record.item as Record<string, unknown>;
    if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
      return {
        ...base,
        kind: "assistant" as TailEventKind,
        summary: clip(item.text),
      };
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
  ...mirrorDiscovery(mirrorRoot, transcriptFor),
  parseLine: parseCodexCloudLine,
};
