import {
  WORK_SWARM_LIMITS, resolvePublishedLaneHeadCommit, sanitizeCheckpointCheckLabel, shouldWithholdCheckCommand,
  validateCheckpoint, workSwarmNodeOf, workTaskCheckpointsOf,
  type CollaborationRecord, type WorkItemRecord, type WorkTaskCheckpoint,
  type WorkVerification, type WorkVerificationPass,
} from "@openscout/protocol";
import { isDeepStrictEqual } from "node:util";
import { runStateOf } from "./work-run.js";

// A head used by the CAS may also be a short ref. Never infer equality from a prefix.
function gitId(value: unknown): string | null {
  return typeof value === "string" && /^(?:[a-f0-9]{7,40}|[a-f0-9]{64})$/i.test(value) ? value : null;
}

function summarize(checkpoint: WorkTaskCheckpoint) {
  const validated = checkpoint.verification == null ? null : validateCheckpoint(checkpoint.verification);
  const evidence = validated?.ok ? validated.checkpoint : null;
  const checks = evidence?.checks ?? [];
  const failed = checks.filter(c => c.exitCode !== 0).length;
  const unbound = checks.filter(c => evidence?.subject.dirty || c.revision !== evidence?.subject.head).length;
  const pass: WorkVerificationPass = {
    checkpointId: checkpoint.id, at: checkpoint.createdAt, headCommit: gitId(checkpoint.headCommit),
    revision: evidence?.subject.head ?? null, total: checks.length, failed, unbound,
    status: validated && !validated.ok ? "invalid" : !checks.length ? "unchecked"
      : failed ? "failed" : unbound ? "unbound" : "passed",
  };
  return { pass, evidence };
}

/** Project the same bounded history and lane head used by the checkpoint writer. */
export function workVerification(
  record: WorkItemRecord, records: Record<string, CollaborationRecord>, now: number, checkpointId?: string,
): WorkVerification | null {
  const checkpoints = workTaskCheckpointsOf(record).slice(-WORK_SWARM_LIMITS.maxCheckpointsPerTask);
  const laneHeadCommit = gitId(resolvePublishedLaneHeadCommit(record, workSwarmNodeOf(record), checkpoints, records));
  const entries = checkpoints.filter(c => c.workId === record.id && /^[\w.:-]{1,200}$/.test(c.id)
    && Number.isSafeInteger(c.createdAt)).reverse().map(summarize);
  // A newer progress note must leave the last result inspectable, clearly marked as earlier.
  const entry = checkpointId ? entries.find(e => e.pass.checkpointId === checkpointId)
    : entries.find(e => e.pass.status !== "unchecked") ?? entries[0];
  if (checkpointId && !entry) return null;
  const evidence = entry?.evidence;
  const selected = entry ? {
    ...entry.pass, checkedAt: evidence?.createdAt ?? null, dirty: evidence?.subject.dirty ?? false,
    checks: (evidence?.checks ?? []).map((c, i) => ({
      label: sanitizeCheckpointCheckLabel(c.command, i), exitCode: c.exitCode,
      durationMs: c.durationMs, bound: !evidence?.subject.dirty && c.revision === evidence?.subject.head,
    })),
  } : null;
  const latest = checkpoints.at(-1);
  const basis = (): WorkVerification["basis"] => {
    if (!selected || !evidence || !selected.total) return "unverified";
    if (selected.checkpointId !== latest?.id) return "earlier";
    if (record.runContract && (latest.actorId !== record.runContract.writer.ownerId
      || !isDeepStrictEqual(runStateOf(record).handoff?.checkpoint, evidence))) return "unverified";
    if (!selected.headCommit || !laneHeadCommit || selected.headCommit.length !== selected.revision?.length
      || laneHeadCommit.length !== selected.revision.length) return "unknown";
    if (selected.headCommit !== selected.revision || laneHeadCommit !== selected.revision) return "different_head";
    return "latest";
  };
  return {
    schema: "scout.work-verification/v1", workId: record.id, asOf: now,
    ...(record.title && !shouldWithholdCheckCommand(record.title) && { title: record.title.slice(0, 160) }),
    ...(checkpointId && { pinned: true }), laneHeadCommit, history: entries.map(e => e.pass), selected, basis: basis(),
  };
}
