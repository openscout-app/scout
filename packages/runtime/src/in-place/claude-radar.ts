import type { ObservedSessionDelivery } from "@openscout/protocol";
import { readClaudeSessionRecords, type ClaudeSessionRecord } from "../claude-session-records.js";
import { resolveClaudeExecutable } from "../tool-resolution.js";
import { askClaudeChannel, claudeChannelState, isClaudeChannelSessionId } from "./claude-channel-socket.js";
import { findClaudeBackground, listBackgroundAgents } from "./claude-attach.js";

// One lazy record scan and at most one CLI listing for the returned page.
// This is an observation only. A send always repeats the ownership checks.
export function claudeRadarReader() {
  let records: Promise<ClaudeSessionRecord[]> | undefined;
  let agents: Promise<unknown[]> | undefined;
  const list = () => agents ??= listBackgroundAgents(resolveClaudeExecutable()?.path ?? "claude");
  return async (sessionId: string): Promise<ObservedSessionDelivery | undefined> => {
    if (!isClaudeChannelSessionId(sessionId)) return;
    const matches = (await (records ??= readClaudeSessionRecords())).filter(row => row.sessionId === sessionId);
    if (!matches.length) return;
    if (matches.length !== 1) return { via: null, state: "conflict" };
    const record = matches[0]!;
    if (record.tmux?.session.startsWith("flat-")) return;
    const reply = await askClaudeChannel({ op: "ping", sessionId }, { timeoutMs: 300 });
    const channel = claudeChannelState(reply, sessionId, record.pid);
    if (channel === "conflict") return { via: null, state: "conflict" };
    const status = record.status === "waiting" ? "blocked" : record.status === "shell" ? "idle" : record.status ?? "unknown";
    if (channel === "verified") return { via: "claude-channel", state: status };
    if (record.kind !== "bg" || record.tmux) return;
    const job = await findClaudeBackground(record, process.env, list);
    if (!job) return { via: null, state: "unavailable" };
    const state = status === "idle" ? job.activity : status;
    return { via: "claude-attach", state: state === "composing" ? "blocked" : state };
  };
}
