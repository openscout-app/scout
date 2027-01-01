/**
 * Operator approvals for steering cloud sessions that were started outside Scout.
 *
 * The runtime owns these records. Nothing on an invocation can stand in for one:
 * an approval exists only because the local operator minted it here, it covers one
 * exact (requester, session, prompt), and the first matching turn uses it up.
 *
 * Records live in memory. A restart drops unused approvals, so the operator
 * approves again; it never revives a used one.
 */

import { createHash, randomUUID } from "node:crypto";
import type { MetadataMap, ScoutAttribution } from "@openscout/protocol";

export const CLOUD_STEER_APPROVAL_DEFAULT_TTL_MS = 10 * 60_000;
export const CLOUD_STEER_APPROVAL_MAX_TTL_MS = 60 * 60_000;
export const CLOUD_STEER_APPROVAL_REQUIRED_CODE = "external_cloud_approval_required" as const;
const MAX_LIVE_APPROVALS = 500;

/** The retired self-approval flag. Nothing reads it; no invocation may carry it. */
const EXTERNAL_CLOUD_STEER_KEYS = ["externalCloudSteerApproved"] as const;

/** Approval facts that only the runtime may write, never a client. */
const CLIENT_RESERVED_APPROVAL_KEYS = [
  ...EXTERNAL_CLOUD_STEER_KEYS,
  "a2aOperatorApproved",
  "a2aApprovalId",
] as const;

function withoutKeys<T extends MetadataMap | undefined>(metadata: T, keys: readonly string[]): T {
  if (!metadata || typeof metadata !== "object" || !keys.some((key) => Object.hasOwn(metadata, key))) return metadata;
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => !keys.includes(key))) as T;
}

/** Drop approval claims from metadata a client supplied. */
export function stripClientApprovalMetadata<T extends MetadataMap | undefined>(metadata: T): T {
  return withoutKeys(metadata, CLIENT_RESERVED_APPROVAL_KEYS);
}

/**
 * Drop the external cloud steering flag from any invocation, whoever built it.
 * A2A approval facts stay: the runtime itself writes those before acceptance.
 */
export function stripExternalCloudSteerMetadata<T extends MetadataMap | undefined>(metadata: T): T {
  return withoutKeys(metadata, EXTERNAL_CLOUD_STEER_KEYS);
}

export type CloudSteerApprovalSubject = {
  requesterId: string;
  /** The provider's session id, with or without a `session:<provider>:` prefix. */
  sessionId: string;
  prompt: string;
};

export type CloudSteerApproval = {
  id: string;
  requesterId: string;
  sessionId: string;
  promptHash: string;
  approvedBy: string;
  createdAt: number;
  expiresAt: number;
};

export class CloudSteerApprovalError extends Error {}

export function cloudSteerPromptHash(prompt: string): string {
  return createHash("sha256").update(prompt.trim()).digest("hex");
}

function nativeCloudSessionId(sessionId: string): string {
  return sessionId.trim().replace(/^(?:session:)?(?:managed-agents|codex-cloud):/u, "").trim();
}

function approvalKey(subject: CloudSteerApprovalSubject): string {
  return JSON.stringify([
    subject.requesterId.trim(),
    nativeCloudSessionId(subject.sessionId),
    cloudSteerPromptHash(subject.prompt),
  ]);
}

export class CloudSteerApprovalStore {
  private readonly approvals = new Map<string, CloudSteerApproval>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Record one approval. Approving the same subject again replaces it; approvals do not add up. */
  mint(
    subject: CloudSteerApprovalSubject,
    attribution: ScoutAttribution,
    ttlMs: number = CLOUD_STEER_APPROVAL_DEFAULT_TTL_MS,
  ): CloudSteerApproval {
    if (attribution.source !== "local-admin") {
      throw new CloudSteerApprovalError("Only the local operator can approve steering an external cloud session.");
    }
    const requesterId = subject.requesterId.trim();
    const sessionId = nativeCloudSessionId(subject.sessionId);
    if (!requesterId || !sessionId || !subject.prompt.trim()) {
      throw new CloudSteerApprovalError("requesterId, sessionId and prompt are required.");
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > CLOUD_STEER_APPROVAL_MAX_TTL_MS) {
      throw new CloudSteerApprovalError(`ttlMs must be between 1 and ${CLOUD_STEER_APPROVAL_MAX_TTL_MS}.`);
    }
    const createdAt = this.now();
    for (const [key, approval] of this.approvals) {
      if (approval.expiresAt <= createdAt) this.approvals.delete(key);
    }
    const key = approvalKey(subject);
    if (!this.approvals.has(key) && this.approvals.size >= MAX_LIVE_APPROVALS) {
      throw new CloudSteerApprovalError("Too many unused cloud steering approvals. Wait for some to expire.");
    }
    const approval: CloudSteerApproval = {
      id: `cloud-steer-${randomUUID()}`,
      requesterId,
      sessionId,
      promptHash: cloudSteerPromptHash(subject.prompt),
      approvedBy: attribution.actorId,
      createdAt,
      expiresAt: createdAt + ttlMs,
    };
    this.approvals.set(key, approval);
    return approval;
  }

  /** Use up the matching approval. Synchronous, so two turns can never share one. */
  consume(subject: CloudSteerApprovalSubject): CloudSteerApproval | null {
    const key = approvalKey(subject);
    const approval = this.approvals.get(key);
    if (!approval) return null;
    this.approvals.delete(key);
    return approval.expiresAt > this.now() ? approval : null;
  }
}
