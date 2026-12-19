/**
 * Provider-neutral Board Data Store contract.
 *
 * Scout exposes two collaboration modes:
 *   1. Direct (1:1 ask / reply / steer on Scout Spine)
 *   2. Board (default target-free group space: channels, threads, tasks, claims)
 *
 * Board delegates channel/thread/task/claim persistence to a pluggable
 * BoardStoreProvider configured once per host/workspace (`local`, `cloud`, or
 * `vercel`). Switching providers never changes Scout's UI, custody rules,
 * sandboxing, or lineage receipts.
 */

import type { VercelBoardTaskState, VercelBoardTransportKind } from "./vercel-board.js";

export const BOARD_STORE_PROVIDER_KINDS = ["local", "cloud", "vercel"] as const;
export type BoardStoreProviderKind = (typeof BOARD_STORE_PROVIDER_KINDS)[number];

export function isBoardStoreProviderKind(value: unknown): value is BoardStoreProviderKind {
  return typeof value === "string" && (BOARD_STORE_PROVIDER_KINDS as readonly string[]).includes(value);
}

export const BOARD_STORE_DEFAULT_CHANNEL = "general";

export interface BoardStoreProviderConfig {
  provider: BoardStoreProviderKind;
  /** Optional connection ID when provider is `cloud` or `vercel`. */
  connectionId?: string;
  /** Default channel when callers omit a channel name. */
  defaultChannel?: string;
  updatedAt?: number;
}

export interface BoardStoreProviderOptionStatus {
  provider: BoardStoreProviderKind;
  available: boolean;
  configured: boolean;
  transport: "local" | VercelBoardTransportKind;
  connectionId?: string;
  endpoint: string;
  detail?: string;
}

export interface BoardStoreListenerPresence {
  nodeId: string;
  principal: string;
  agents: string[];
  channels: string[];
  active: boolean;
  lastSeenAt: string;
}

export interface BoardStorePresenceSnapshot {
  provider: BoardStoreProviderKind;
  now: string;
  listeners: BoardStoreListenerPresence[];
  /** Presence checks never append rows to the security audit log. */
  auditRowsWritten: 0;
}

export interface BoardStoreProviderStatus {
  active: BoardStoreProviderKind;
  transport: "local" | VercelBoardTransportKind;
  connectionId: string | null;
  endpoint: string;
  defaultChannel: string;
  reachable: boolean;
  detail?: string;
  providers: BoardStoreProviderOptionStatus[];
  /** Explicit reminder of what remains on the executing host's Scout runtime. */
  scoutRuntimeOwns: readonly string[];
}

export interface BoardStoreChannelSummary {
  channel: string;
  messages?: number;
  threads?: number;
  lastIndex?: number;
}

export interface BoardStorePostMessageInput {
  channel?: string;
  text: string;
  re?: string;
  labels?: Record<string, string>;
  clientId?: string;
  profile?: string | null;
  noSync?: boolean;
}

export interface BoardStoreCreateTaskInput {
  channel?: string;
  text: string;
  labels?: Record<string, string>;
  needs?: string[];
  clientId?: string;
  profile?: string | null;
  noSync?: boolean;
}

export interface BoardStoreClaimTaskInput {
  taskId: string;
  leaseSeconds?: number;
  profile?: string | null;
}

export type BoardStoreSettleOutcome = "completed" | "failed" | "released" | "blocked";

export interface BoardStoreSettleTaskInput {
  taskId: string;
  outcome: BoardStoreSettleOutcome;
  epoch: number;
  token: string;
  result?: string;
  reason?: string;
  blockKind?: "needs_input" | "awaiting_approval";
  profile?: string | null;
}

export interface BoardStoreSetProviderInput {
  provider: BoardStoreProviderKind;
  connectionId?: string;
  defaultChannel?: string;
}

export interface BoardStoreMessageRecord {
  id: string;
  channel: string;
  text: string;
  re: string | null;
  replyTo?: string | null;
  labels: Record<string, string>;
  deleted: boolean;
  noSync?: boolean;
  createdAt?: string;
  editedAt?: string | null;
  version: number;
  revision?: number;
  by?: { actor: string; principal: string; profile: string | null };
  task?: {
    state: VercelBoardTaskState;
    owner: string;
    by: string;
    for: string | null;
    needs: string[];
    epoch: number;
    claim: { actor: string; until: string } | null;
    blocked: { kind: string | null; reason: string } | null;
    result: string | null;
    reason: string | null;
  };
}

export function validateBoardStoreProviderConfig(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return ["board store provider config must be an object"];
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];
  if (!isBoardStoreProviderKind(obj.provider)) {
    errors.push(`provider must be one of ${BOARD_STORE_PROVIDER_KINDS.join(", ")}`);
  }
  if (obj.connectionId !== undefined && (typeof obj.connectionId !== "string" || !obj.connectionId.trim())) {
    errors.push("connectionId must be a non-empty string when present");
  }
  if (obj.defaultChannel !== undefined) {
    if (typeof obj.defaultChannel !== "string" || !obj.defaultChannel.trim() || obj.defaultChannel.length > 128) {
      errors.push("defaultChannel must be a non-empty string (<= 128 chars)");
    }
  }
  if (obj.updatedAt !== undefined && (typeof obj.updatedAt !== "number" || !Number.isFinite(obj.updatedAt))) {
    errors.push("updatedAt must be a finite number");
  }
  return errors;
}
