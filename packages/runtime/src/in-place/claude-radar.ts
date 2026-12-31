import type { ObservedSessionDelivery } from "@openscout/protocol";
import { readClaudeSessionRecords, type ClaudeSessionRecord } from "../claude-session-records.js";
import { defineProbeFamily, probeRunOutput } from "../system-probes/registry.js";
import { resolveClaudeExecutable } from "../tool-resolution.js";
import { askClaudeChannel, claudeChannelState, isClaudeChannelSessionId } from "./claude-channel-socket.js";
import { findClaudeBackground, listBackgroundAgents } from "./claude-attach.js";

/** `claude agents --json` starts a whole CLI, so radar reads share one listing. */
const backgroundAgentsProbe = defineProbeFamily<string, unknown[]>({
  id: "radar.claudeAgents",
  ttlMs: 5_000,
  maxStaleMs: 30_000,
  timeoutMs: 4_000,
  maxKeys: 4,
  idleKeyTtlMs: 10 * 60_000,
  maxConcurrentKeys: 1,
  normalizeKey: (claude) => claude,
  // Dated from its start: a job that changes while the CLI runs is newer than the listing.
  run: async (claude, ctx) => probeRunOutput(await listBackgroundAgents(claude), { backend: "local", generatedAt: ctx.startedAt }),
});

/**
 * A listing taken after this job last moved. Claude dates the start and each
 * status change in the session record, which radar reads every time. Only an
 * idle record defers to the listing for its state; otherwise the listing just
 * has to know the job.
 */
async function backgroundAgentsSince(record: ClaudeSessionRecord): Promise<unknown[]> {
  const handle = backgroundAgentsProbe.for(resolveClaudeExecutable()?.path ?? "claude");
  const movedAt = Math.max(record.startedAt ?? 0, record.status === "idle" ? record.statusUpdatedAt ?? 0 : 0);
  let held = handle.snapshot();
  if (held.value && held.at !== null && held.at >= movedAt) return handle.read().value ?? held.value;
  if (held.value) handle.invalidate("background job moved");
  held = await handle.fresh();
  if (!held.value) throw new Error(held.error?.message ?? "No Claude agent list");
  return held.value;
}

// One lazy record scan for the returned page, and a shared CLI listing.
// This is an observation only. A send always repeats the ownership checks.
export function claudeRadarReader() {
  let records: Promise<ClaudeSessionRecord[]> | undefined;
  return async (sessionId: string): Promise<ObservedSessionDelivery | undefined> => {
    if (!isClaudeChannelSessionId(sessionId)) return;
    const matches = (await (records ??= readClaudeSessionRecords())).filter(row => row.sessionId === sessionId);
    if (!matches.length) return;
    if (matches.length !== 1) return { via: null, state: "conflict" };
    const record = matches[0];
    if (record.tmux?.session.startsWith("flat-")) return;
    const reply = await askClaudeChannel({ op: "ping", sessionId }, { timeoutMs: 300 });
    const channel = claudeChannelState(reply, sessionId, record.pid);
    if (channel === "conflict") return { via: null, state: "conflict" };
    const status = record.status === "waiting" ? "blocked" : record.status === "shell" ? "idle" : record.status ?? "unknown";
    if (channel === "verified") return { via: "claude-channel", state: status };
    if (record.kind !== "bg" || record.tmux) return;
    const job = await findClaudeBackground(record, process.env, () => backgroundAgentsSince(record));
    if (!job) return { via: null, state: "unavailable" };
    const state = status === "idle" ? job.activity : status;
    return { via: "claude-attach", state: state === "composing" ? "blocked" : state };
  };
}
