/**
 * Shared runtime continuity check across restarts (`scout update`, `scout deliver`).
 *
 * Confirms the host's identity (`nodeId`, `keyId`), store directory, and
 * durable message count did not regress across a service restart.
 */
export type RuntimeContinuitySnapshot = {
  nodeId: string | null;
  keyId: string | null;
  storePath: string | null;
  messageCount: number | null;
  peerKeys?: string[];
};

export type RuntimeContinuityCheck = {
  ok: boolean;
  before: RuntimeContinuitySnapshot;
  after: RuntimeContinuitySnapshot;
  mismatches: string[];
};

export function verifyPostRestartContinuity(
  before: RuntimeContinuitySnapshot,
  after: RuntimeContinuitySnapshot,
): RuntimeContinuityCheck {
  const mismatches: string[] = [];
  if (before.nodeId && after.nodeId && before.nodeId !== after.nodeId) {
    mismatches.push(`nodeId changed (${before.nodeId} -> ${after.nodeId})`);
  } else if (before.nodeId && !after.nodeId) {
    mismatches.push(`nodeId missing after restart (was ${before.nodeId})`);
  }
  if (before.keyId && after.keyId && before.keyId !== after.keyId) {
    mismatches.push(`keyId changed (${before.keyId} -> ${after.keyId})`);
  } else if (before.keyId && !after.keyId) {
    mismatches.push(`keyId missing after restart (was ${before.keyId})`);
  }
  if (before.storePath && after.storePath && before.storePath !== after.storePath) {
    mismatches.push(`storePath changed (${before.storePath} -> ${after.storePath})`);
  }
  if (
    typeof before.messageCount === "number"
    && typeof after.messageCount === "number"
    && after.messageCount < before.messageCount
  ) {
    mismatches.push(`messageCount regressed (${before.messageCount} -> ${after.messageCount})`);
  }
  if (before.storePath && !after.storePath) mismatches.push("storePath missing after restart");
  if (before.messageCount !== null && after.messageCount === null) mismatches.push("messageCount missing after restart");
  if (before.peerKeys?.some(key => !after.peerKeys?.includes(key))) mismatches.push("trusted mesh peers missing after restart");
  return { ok: mismatches.length === 0, before, after, mismatches };
}
