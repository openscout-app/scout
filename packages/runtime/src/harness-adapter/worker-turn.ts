import type { AgentHarness } from "@openscout/protocol";

import { observeClaudeSessionForTmuxSession, type ClaudeSessionRecord } from "../claude-session-records.js";

/**
 * What a worker's harness says about its own turn.
 *
 * tmux cannot answer this for a detached worker. `session_activity` stays at
 * the time the session was created, so a working agent looks idle, and
 * `window_activity` moves each time an idle Claude redraws its status line, so
 * an idle agent looks busy.
 */
export type WorkerTurn =
  | { state: "idle"; since: number }
  | { state: "busy" }
  /** The harness should report its state, but no report could be tied to this process. */
  | { state: "unknown" };

/**
 * Claude reports `shell` when its turn ended and a background command still
 * runs. That is work, until it has been silent this long: a forgotten server or
 * watcher must not keep the worker forever.
 */
export const BACKGROUND_SHELL_GRACE_MS = 4 * 60 * 60_000;

export function claudeWorkerTurn(
  record: Pick<ClaudeSessionRecord, "status" | "statusUpdatedAt">,
  now: number,
): WorkerTurn {
  if (record.status === "busy" || record.status === "waiting") return { state: "busy" };
  const since = record.statusUpdatedAt;
  if (!record.status || typeof since !== "number" || since <= 0) return { state: "unknown" };
  if (record.status === "shell" && now - since < BACKGROUND_SHELL_GRACE_MS) return { state: "busy" };
  return { state: "idle", since };
}

/** Reads the record of the exact process in the tmux session's pane. */
export async function readClaudeWorkerTurn(
  tmuxSession: string,
  options: { now?: number; observe?: typeof observeClaudeSessionForTmuxSession } = {},
): Promise<WorkerTurn> {
  const observed = await (options.observe ?? observeClaudeSessionForTmuxSession)({ tmuxSession }).catch(() => null);
  return observed?.ok ? claudeWorkerTurn(observed.record, options.now ?? Date.now()) : { state: "unknown" };
}

/** The reader for a harness that reports its own turn; undefined when the tmux clocks have to do. */
export function workerTurnReader(harness?: AgentHarness): ((tmuxSession: string) => Promise<WorkerTurn>) | undefined {
  return harness === "claude" ? (tmuxSession) => readClaudeWorkerTurn(tmuxSession) : undefined;
}
