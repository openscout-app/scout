import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  isValidA2AApprovalDecision,
  type A2AApprovalDecision,
  type A2AApprovalStatus,
  type A2APendingApprovalRecord,
  type AgentExposureScope,
} from "@openscout/protocol";

export const A2A_APPROVALS_FILENAME = "a2a-approvals.json" as const;
const MAX_STORED_APPROVALS = 200;
const MAX_TEXT_PREVIEW_BYTES = 16 * 1024;

export interface BrokerA2AApprovalStoreOptions {
  /** Support directory for durable JSON persistence; omit for in-memory store (tests). */
  supportDirectory?: string;
  now?: () => number;
}

export interface EnqueueA2AApprovalInput {
  edgeTaskId: string;
  workloadId: string;
  agentId: string;
  callerPrincipalId: string;
  issuer: string;
  subject: string;
  scope: Exclude<AgentExposureScope, "machine">;
  teamId?: string;
  text: string;
  expiresAt: string;
}

export interface BrokerA2AApprovalStore {
  enqueueOrGet(input: EnqueueA2AApprovalInput): A2APendingApprovalRecord;
  get(approvalId: string): A2APendingApprovalRecord | null;
  getByEdgeTaskId(edgeTaskId: string): A2APendingApprovalRecord | null;
  list(options?: { status?: A2AApprovalStatus | "all"; limit?: number }): A2APendingApprovalRecord[];
  decide(
    approvalId: string,
    decision: A2AApprovalDecision,
    options?: { note?: string; decidedBy?: string },
  ): A2APendingApprovalRecord | null;
  markDispatched(approvalId: string, brokerFlightId: string): A2APendingApprovalRecord | null;
  expireStale(): number;
}

function generateApprovalId(): string {
  return `a2a_apr_${randomBytes(12).toString("hex")}`;
}

function clampText(raw: string): string {
  if (Buffer.byteLength(raw, "utf8") <= MAX_TEXT_PREVIEW_BYTES) return raw;
  return `${raw.slice(0, 4096)}… [truncated]`;
}

function isExpiredRecord(record: A2APendingApprovalRecord, nowMs: number): boolean {
  const exp = Date.parse(record.expiresAt);
  return Number.isFinite(exp) && exp <= nowMs;
}

/**
 * Durable operator approval queue for remote A2A tasks targeting agents with
 * `posture === "approve-on-effect"`.
 *
 * Fail-closed invariants:
 * - Every remote `approve-on-effect` task stays `"pending"` until an explicit
 *   local operator decision (`"approve"` or `"deny"`) is recorded.
 * - Decisions are single-shot: `"denied"` or `"expired"` records can never
 *   transition back to `"approved"`.
 * - Expired pending records automatically resolve to `"expired"` on read/list/decide.
 */
export function createBrokerA2AApprovalStore(
  options: BrokerA2AApprovalStoreOptions = {},
): BrokerA2AApprovalStore {
  const now = options.now ?? Date.now;
  const filePath = options.supportDirectory
    ? join(options.supportDirectory, A2A_APPROVALS_FILENAME)
    : null;

  const records = new Map<string, A2APendingApprovalRecord>();
  const byEdgeTask = new Map<string, string>();

  function loadFromDisk(): void {
    if (!filePath || !existsSync(filePath)) return;
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as { approvals?: unknown };
      if (!Array.isArray(parsed.approvals)) return;
      for (const item of parsed.approvals) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Partial<A2APendingApprovalRecord>;
        if (
          typeof rec.approvalId === "string"
          && typeof rec.edgeTaskId === "string"
          && typeof rec.workloadId === "string"
          && typeof rec.agentId === "string"
          && typeof rec.callerPrincipalId === "string"
        ) {
          const full = rec as A2APendingApprovalRecord;
          records.set(full.approvalId, full);
          byEdgeTask.set(full.edgeTaskId, full.approvalId);
        }
      }
    } catch {
      // Corrupt or unreadable state file fails safe with an empty queue.
    }
  }

  function persistToDisk(): void {
    if (!filePath) return;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      const ordered = [...records.values()]
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, MAX_STORED_APPROVALS);
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, `${JSON.stringify({ version: 1, approvals: ordered }, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmp, filePath);
    } catch {
      // Non-fatal persistence error; in-memory state stays authoritative for the process.
    }
  }

  loadFromDisk();

  function expireStale(): number {
    const nowMs = now();
    let changed = 0;
    for (const record of records.values()) {
      if (record.status === "pending" && isExpiredRecord(record, nowMs)) {
        record.status = "expired";
        record.decidedAt = new Date(nowMs).toISOString();
        changed += 1;
      }
    }
    if (changed > 0) persistToDisk();
    return changed;
  }

  return {
    enqueueOrGet(input) {
      expireStale();
      const existingId = byEdgeTask.get(input.edgeTaskId);
      if (existingId) {
        const existing = records.get(existingId);
        if (existing) return { ...existing };
      }
      const approvalId = generateApprovalId();
      const nowIso = new Date(now()).toISOString();
      const record: A2APendingApprovalRecord = {
        approvalId,
        edgeTaskId: input.edgeTaskId,
        workloadId: input.workloadId,
        agentId: input.agentId,
        callerPrincipalId: input.callerPrincipalId,
        issuer: input.issuer,
        subject: input.subject,
        scope: input.scope,
        ...(input.teamId ? { teamId: input.teamId } : {}),
        posture: "approve-on-effect",
        text: clampText(input.text),
        status: isExpiredRecord({ expiresAt: input.expiresAt } as A2APendingApprovalRecord, now())
          ? "expired"
          : "pending",
        createdAt: nowIso,
        expiresAt: input.expiresAt,
      };
      records.set(approvalId, record);
      byEdgeTask.set(input.edgeTaskId, approvalId);
      persistToDisk();
      return { ...record };
    },

    get(approvalId) {
      expireStale();
      const found = records.get(approvalId);
      return found ? { ...found } : null;
    },

    getByEdgeTaskId(edgeTaskId) {
      expireStale();
      const id = byEdgeTask.get(edgeTaskId);
      if (!id) return null;
      const found = records.get(id);
      return found ? { ...found } : null;
    },

    list(opts = {}) {
      expireStale();
      const status = opts.status ?? "all";
      const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
      return [...records.values()]
        .filter((record) => status === "all" || record.status === status)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, limit)
        .map((record) => ({ ...record }));
    },

    decide(approvalId, decision, opts = {}) {
      expireStale();
      if (!isValidA2AApprovalDecision(decision)) {
        throw new Error(`Invalid A2A approval decision: ${String(decision)}`);
      }
      const record = records.get(approvalId);
      if (!record) return null;
      if (record.status !== "pending") {
        // Single-shot transition: never flip a decided or expired approval.
        return { ...record };
      }
      record.status = decision === "approve" ? "approved" : "denied";
      record.decidedAt = new Date(now()).toISOString();
      if (opts.decidedBy?.trim()) record.decidedBy = opts.decidedBy.trim();
      if (opts.note?.trim()) record.decisionNote = opts.note.trim().slice(0, 500);
      persistToDisk();
      return { ...record };
    },

    markDispatched(approvalId, brokerFlightId) {
      const record = records.get(approvalId);
      if (!record) return null;
      record.brokerFlightId = brokerFlightId;
      persistToDisk();
      return { ...record };
    },

    expireStale,
  };
}
