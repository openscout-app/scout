/**
 * A direct fallback run: the caller ran a local harness itself because the
 * runtime did not answer. The caller reports the run afterwards, and the
 * runtime records it as a finished ask.
 */
export interface ScoutFallbackRunReport {
  /** The ask's request id. The same request id and start time name the same run. */
  requestId: string;
  /** Who asked. Absent on receipts written before it was kept. */
  requesterId?: string;
  /** The request text. Absent on receipts written before it was kept. */
  body?: string;
  projectPath: string;
  harness: string;
  /** The model as the caller named it. */
  requestedModel?: string;
  /** The model id the harness received. */
  model?: string;
  /** The harness's own session id, when it printed one. */
  nativeSessionId?: string;
  startedAt: number;
  completedAt: number;
  ok: boolean;
  /** Absent when the harness never started, timed out or never reported back. */
  exitCode?: number;
  output?: string;
  error?: string;
  /** Why the runtime could not take the ask. */
  fallbackReason: string;
}

/**
 * The receipt a caller keeps on disk for each fallback run. It is written
 * before the run with `running: true` and rewritten when the run ends, so a
 * caller that dies midway still leaves the request behind.
 */
export interface ScoutFallbackRunReceipt {
  schemaVersion: 2;
  mode: "direct_fallback";
  running?: boolean;
  run: ScoutFallbackRunReport;
  /** Set once the runtime has recorded the run. */
  imported?: { at: number; invocationId: string };
}

/** The runtime's answer to a reported run. */
export interface ScoutFallbackRunRecord {
  invocationId: string;
  flightId: string;
  messageId: string;
  conversationId: string;
  targetAgentId: string;
  state: "completed" | "failed";
  /** False when the run was already recorded. */
  recorded: boolean;
}
