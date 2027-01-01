import { shapeAttentionContext, type AttentionContext } from "@openscout/agent-sessions/attention-context";
/**
 * Permission requests the runtime holds (question records carrying
 * `metadata.permissionRequest`): native Claude Code hooks and managed
 * tmux/Codex sessions. They push to the phone with the request id as the
 * push item id; this lists them in the phone's inbox and answers them through
 * the runtime's decide route, as the web app does.
 *
 * Approve is always the narrowest grant the session offers (allow once). The
 * runtime revalidates the prompt before it sends anything, so a stale tap is
 * refused there, not here.
 */

import { basename } from "node:path";

import type { CollaborationRecord } from "@openscout/protocol";
import { nativeActorName, VERCEL_BOARD_ADAPTER_ID } from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError, type NativePermissionDisplay } from "@openscout/runtime";

import {
  decideScoutPermission,
  loadScoutBrokerContext,
  resolveScoutBrokerUrl,
  type ScoutBrokerSnapshot,
} from "../broker/service.ts";
import type { MobileInboxItem } from "../pairing/runtime/bridge/router.ts";

export type MobilePermissionDecision = "approve" | "always" | "deny";

export type MobilePermissionDecideResult =
  | { ok: true }
  | { ok: false; code: "refused" | "unconfirmed" | "ended" | "unreachable"; message: string };

type RuntimeBroker = { baseUrl: string; snapshot: ScoutBrokerSnapshot };

export type RuntimePermissionDeps = {
  /** The runtime's snapshot. Null when it cannot be reached. */
  loadBroker?: () => Promise<RuntimeBroker | null>;
};

const READ_TIMEOUT_MS = 2_000;

const MESSAGES = {
  refused: "It was answered elsewhere or changed. Refresh and look again.",
  unconfirmed: "The decision may not have reached the session. Check it there.",
  ended: "The session isn't waiting on this anymore.",
  unreachable: "Couldn't reach the runtime.",
} as const;

const COLLAB_FAST_PATH_LIMIT = 200;

function isValidCollaborationRecordEntry(value: unknown): value is CollaborationRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.id === "string" && candidate.id.length > 0
    && typeof candidate.kind === "string" && candidate.kind.length > 0
    && typeof candidate.state === "string" && candidate.state.length > 0;
}

async function readOpenPermissionRecords(
  baseUrl: string,
  signal: AbortSignal,
): Promise<{ records: CollaborationRecord[]; exhaustive: boolean } | null> {
  try {
    const payload = await requestScoutBrokerJson<unknown>(
      baseUrl,
      `/v1/collaboration/records?kind=question&state=open&limit=${COLLAB_FAST_PATH_LIMIT}`,
      { signal },
    );
    const rawRecords = Array.isArray(payload)
      ? payload
      : (payload && typeof payload === "object" && Array.isArray((payload as { records?: unknown }).records))
        ? (payload as { records: unknown[] }).records
        : null;
    if (!rawRecords || !rawRecords.every(isValidCollaborationRecordEntry)) return null;
    return {
      records: rawRecords,
      exhaustive: rawRecords.length < COLLAB_FAST_PATH_LIMIT,
    };
  } catch {
    return null;
  }
}

function defaultLoadBroker(baseUrl?: string): Promise<RuntimeBroker | null> {
  return loadScoutBrokerContext(baseUrl, {
    scope: "conversations",
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
}

async function readBroker(
  deps: RuntimePermissionDeps,
  baseUrl?: string,
): Promise<RuntimeBroker | null> {
  return (deps.loadBroker ?? (() => defaultLoadBroker(baseUrl)))().catch(() => null);
}

type OpenPermission = {
  record: CollaborationRecord;
  version: string;
  sessionId: string | null;
  projectRoot: string | null;
  invocationId: string | null;
  decisions: string[];
  rulePreview: string[];
  native: boolean;
  harness: string | null;
  harnessSessionId: string | null;
  display: NativePermissionDisplay | undefined;
  context: AttentionContext | null;
};

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The runtime's display as stored on the record; malformed parts are dropped. */
export function parsePermissionDisplay(value: unknown): NativePermissionDisplay | undefined {
  const raw = object(value);
  const action = text(raw?.action);
  if (!raw || !action) return undefined;
  const display: NativePermissionDisplay = { action };
  const command = text(raw.command);
  const target = text(raw.target);
  const note = text(raw.note);
  if (command) display.command = command;
  if (target) display.target = target;
  if (note) display.note = note;
  const questions = (Array.isArray(raw.questions) ? raw.questions : []).flatMap((entry) => {
    const q = object(entry);
    const question = text(q?.question);
    if (!q || !question) return [];
    const header = text(q.header);
    const options = (Array.isArray(q.options) ? q.options : []).flatMap((entry) => {
      const option = object(entry);
      const label = text(option?.label);
      const description = text(option?.description);
      return label ? [{ label, ...(description ? { description } : {}) }] : [];
    });
    return [{ ...(header ? { header } : {}), question, options }];
  });
  if (questions.length) display.questions = questions;
  const fields = (Array.isArray(raw.fields) ? raw.fields : []).flatMap((entry) => {
    const field = object(entry);
    const key = text(field?.key);
    const fieldValue = text(field?.value);
    return key && fieldValue ? [{ key, value: fieldValue }] : [];
  });
  if (fields.length) display.fields = fields;
  return display;
}

function parseContext(value: unknown): AttentionContext | null {
  const raw = object(value);
  if (!raw || typeof raw.text !== "string" || !["assistant", "prompt", "task"].includes(String(raw.source))) return null;
  return shapeAttentionContext(raw.text, raw.source as AttentionContext["source"], typeof raw.at === "number" ? raw.at : null);
}

function openPermission(record: CollaborationRecord): OpenPermission | null {
  if (record.kind !== "question" || record.state !== "open") return null;
  const raw = object(record.metadata?.permissionRequest);
  const version = text(raw?.version);
  if (!raw || !version) return null;
  const native = object(raw.native);
  const preview = native?.rulePreview ?? native?.alwaysRules;
  return {
    record,
    version,
    sessionId: text(raw.sessionId) ?? null,
    projectRoot: text(raw.projectRoot) ?? null,
    invocationId: text(raw.invocationId) ?? null,
    decisions: Array.isArray(raw.decisions) ? raw.decisions.filter((d): d is string => typeof d === "string") : [],
    rulePreview: Array.isArray(preview) ? preview.filter((rule): rule is string => typeof rule === "string" && rule.trim().length > 0) : [],
    native: !!native,
    harness: text(native?.harness) ?? text(raw.harness) ?? null,
    harnessSessionId: text(raw.harnessSessionId) ?? null,
    display: parsePermissionDisplay(native?.display ?? raw.display),
    context: parseContext(native?.context),
  };
}

function agentName(snapshot: ScoutBrokerSnapshot, actorId: string): string {
  return nativeActorName(actorId)
    ?? text(snapshot.agents?.[actorId]?.displayName)
    ?? text(snapshot.actors?.[actorId]?.displayName)
    ?? "Agent";
}

function harnessFor(snapshot: ScoutBrokerSnapshot, permission: OpenPermission): string | null {
  if (permission.harness) return permission.harness;
  const actorId = permission.record.createdById;
  const nativeHarness = /^native:([^:]+):/u.exec(actorId)?.[1];
  if (nativeHarness) return nativeHarness;
  const endpoint = Object.values(snapshot.endpoints ?? {}).find((candidate) => candidate.agentId === actorId);
  if (endpoint?.harness) return endpoint.harness;
  const invocation = snapshot.invocations?.[permission.invocationId ?? ""];
  return invocation?.executionResolution?.harness.observed ?? invocation?.executionResolution?.harness.resolved ?? invocation?.execution?.harness ?? null;
}

function mobileDecisions(decisions: string[]): MobilePermissionDecision[] {
  return [
    ...(decisions.includes("once") ? ["approve" as const] : []),
    ...(decisions.includes("project") ? ["always" as const] : []),
    ...(decisions.includes("deny") ? ["deny" as const] : []),
  ];
}

// A Board dispatch is a delivery envelope. A tap should read the worker's
// transcript. Older requests may have it only on the exact live endpoint.
function boardSession(snapshot: ScoutBrokerSnapshot, permission: OpenPermission) {
  if (permission.harness && permission.harnessSessionId) {
    return { harness: permission.harness, sessionId: permission.harnessSessionId };
  }
  if (!permission.sessionId || !permission.invocationId) return;
  const matches = Object.values(snapshot.endpoints ?? {}).filter(endpoint =>
    endpoint.agentId === permission.record.createdById && endpoint.sessionId === permission.sessionId
    && endpoint.metadata?.lastInvocationId === permission.invocationId
    && endpoint.metadata?.pendingExternalSession !== true
    && (!permission.harness || endpoint.harness === permission.harness));
  const endpoint = matches.length === 1 ? matches[0] : undefined;
  const sessionId = text(endpoint?.metadata?.externalSessionId);
  if (endpoint?.harness && sessionId) return { harness: endpoint.harness, sessionId };
}

function permissionInboxItem(snapshot: ScoutBrokerSnapshot, permission: OpenPermission): MobileInboxItem {
  const { record, display } = permission;
  const invocation = snapshot.invocations?.[permission.invocationId ?? ""];
  const onBoard = invocation?.metadata?.source === VERCEL_BOARD_ADAPTER_ID;
  const boardDispatch = !permission.native && onBoard;
  const session = boardDispatch ? boardSession(snapshot, permission) : undefined;
  const harness = boardDispatch ? session?.harness ?? null : harnessFor(snapshot, permission);
  // Board dispatches wrap the task in delivery instructions and append prior
  // results. Show the quoted task heading, never the tail of another result.
  const task = onBoard
    ? text(invocation.metadata?.vercelBoardTaskTitle) ?? /^>[ \t]+([^\r\n]+)/mu.exec(invocation.task)?.[1]
    : invocation?.task;
  return {
    id: record.id,
    kind: "permission",
    createdAt: record.createdAt,
    sessionId: boardDispatch ? session?.sessionId ?? "" : permission.sessionId ?? record.conversationId ?? "",
    conversationId: boardDispatch ? null : record.conversationId ?? null,
    harness: permission.sessionId ? harness : null,
    context: permission.context ?? shapeAttentionContext(task, "task"),
    sessionName: agentName(snapshot, record.createdById),
    adapterType: harness ?? permission.harness ?? (permission.native ? "native" : "tmux"),
    turnId: null,
    blockId: null,
    version: null,
    risk: "medium",
    title: display?.action ?? "Permission request",
    description: text(record.summary) ?? display?.action ?? "Permission request",
    detail: permission.projectRoot ? basename(permission.projectRoot) || null : null,
    permission: {
      ...(display ? { display } : {}),
      decisions: mobileDecisions(permission.decisions),
      ...(permission.decisions.includes("project") && permission.rulePreview.length ? { rulePreview: permission.rulePreview } : {}),
    },
  };
}

const EMPTY_SNAPSHOT = {
  collaborationRecords: {},
  agents: {},
  actors: {},
  endpoints: {},
  invocations: {},
} as unknown as ScoutBrokerSnapshot;

// Keep countdowns and in-flight managed approvals out of the mobile
// attention feed. A native classifier hold or a revoked countdown still
// needs review even when its original policy verdict was "continue".
function actionablePermission(record: CollaborationRecord): OpenPermission | null {
  const request = object(record.metadata?.permissionRequest);
  if (typeof request?.autoApplyAt === "number") return null;
  if (!request?.native && object(record.metadata?.permissionVerdict)?.act === "continue") return null;
  return openPermission(record);
}

/** The runtime materializes declared needs as open operator questions.
 * A failed poll is not an empty inbox: never end an activity on transport error.
 * Only a winning headline needs an actor label, and each phone may track
 * different work: `audiences` picks out the items each one can show. */
export async function liveActivityQuestions(
  baseUrl = resolveScoutBrokerUrl(),
  audiences: ReadonlyArray<(item: MobileInboxItem) => boolean> = [() => true],
): Promise<MobileInboxItem[]> {
  const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
  const page = await readOpenPermissionRecords(baseUrl, signal);
  if (!page) throw new Error("Live Activity questions unavailable");
  const items: MobileInboxItem[] = [];
  for (const record of page.records) {
    const permission = actionablePermission(record);
    if (permission) items.push(permissionInboxItem(EMPTY_SNAPSHOT, permission));
    else if (record.metadata?.operatorNeedMessageId && !record.metadata.permissionRequest
        && record.createdAt >= Date.now() - 86_400_000) {
      items.push({
        id: record.id, kind: "ask", createdAt: record.createdAt,
        sessionId: record.conversationId ?? "", sessionName: record.createdById,
        adapterType: "agent", harness: null, turnId: null, blockId: null, version: null,
        risk: "medium", title: "", description: record.title, detail: null,
      });
    }
  }
  items.sort((a, b) => Number(b.kind === "permission") - Number(a.kind === "permission")
    || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const leads = new Set(audiences.flatMap((shows) => items.find(shows) ?? []));
  await Promise.all([...leads].map(async (lead) => {
    const id = page.records.find(record => record.id === lead.id)?.createdById;
    if (!id) return;
    const actor = await requestScoutBrokerJson<{ record?: { displayName?: string } }>(
      baseUrl, "/v1/actor/" + encodeURIComponent(id), { signal },
    ).catch(() => null);
    lead.sessionName = nativeActorName(id) ?? (actor?.record?.displayName?.trim() || lead.sessionName);
    if (lead.kind === "ask") lead.title = `${lead.sessionName} is asking`;
  }));
  return items;
}

/**
 * One item per actionable permission request. Best-effort: an unreachable runtime
 * adds nothing rather than failing the rest of the inbox.
 */
export async function queryPermissionInboxItems(deps: RuntimePermissionDeps = {}): Promise<MobileInboxItem[]> {
  if (deps.loadBroker) {
    const broker = await readBroker(deps);
    if (!broker) return [];
    const { snapshot } = broker;
    return Object.values(snapshot.collaborationRecords ?? {})
      .map(actionablePermission)
      .filter((permission): permission is OpenPermission => permission !== null)
      .map((permission) => permissionInboxItem(snapshot, permission))
      .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id));
  }

  const baseUrl = resolveScoutBrokerUrl();
  const fast = await readOpenPermissionRecords(baseUrl, AbortSignal.timeout(READ_TIMEOUT_MS));
  const fastPermissions = fast
    ? fast.records
        .map(actionablePermission)
        .filter((permission): permission is OpenPermission => permission !== null)
    : [];
  // Only conclude the inbox is empty when the bounded query was exhaustive.
  if (fast && fast.exhaustive && fastPermissions.length === 0) {
    return [];
  }

  // Signal-bearing loadScoutBrokerContext coalesces with any active in-flight
  // inbox snapshot read and always starts fresh when none is in flight.
  const broker = await readBroker(deps, baseUrl);
  if (!fast) {
    if (!broker) return [];
    const { snapshot } = broker;
    return Object.values(snapshot.collaborationRecords ?? {})
      .map(actionablePermission)
      .filter((permission): permission is OpenPermission => permission !== null)
      .map((permission) => permissionInboxItem(snapshot, permission))
      .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id));
  }

  const snapshot = broker?.snapshot ?? EMPTY_SNAPSHOT;
  // When the fast query was exhaustive (or when the fresh snapshot read failed
  // on a non-exhaustive page), project only the verified fresh records so stale
  // data can never be unioned into the inbox.
  const authoritativePermissions = fast.exhaustive || !broker
    ? fastPermissions
    : Object.values({
        ...(broker.snapshot.collaborationRecords ?? {}),
        ...Object.fromEntries(fast.records.map((record) => [record.id, record])),
      })
        .map(actionablePermission)
        .filter((permission): permission is OpenPermission => permission !== null);

  return authoritativePermissions
    .map((permission) => permissionInboxItem(snapshot, permission))
    .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id));
}

function failure(code: keyof typeof MESSAGES): MobilePermissionDecideResult {
  return { ok: false, code, message: MESSAGES[code] };
}

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOENT",
  "EACCES",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "ConnectionRefused",
  "FailedToOpenSocket",
]);

/**
 * How a decide call failed. A response the runtime sent says what happened;
 * a connection that never opened means nothing was sent. Anything else (a
 * timeout, a dropped connection) may have reached the session.
 */
function decideFailure(error: unknown): MobilePermissionDecideResult {
  const status = error instanceof ScoutBrokerHttpError
    ? error.status
    : typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : null;
  if (status === 410) return failure("ended");
  if (status === 502) return failure("unconfirmed");
  if (status !== null) return failure(status >= 500 ? "unconfirmed" : "refused");
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string" && UNREACHABLE_CODES.has(code)) return failure("unreachable");
  return failure("unconfirmed");
}

/**
 * The operator's decision on a runtime permission request. Approve sends
 * allow-once; always sends project-scoped allow-always; deny sends deny.
 * Expected refusals are values, not errors.
 */
export async function decideMobilePermission(
  input: { requestId: string; decision: MobilePermissionDecision },
  deps: RuntimePermissionDeps & { decide?: typeof decideScoutPermission } = {},
): Promise<MobilePermissionDecideResult> {
  let baseUrl: string | null = null;
  let record: CollaborationRecord | undefined;
  if (!deps.loadBroker) {
    const candidateBaseUrl = resolveScoutBrokerUrl();
    const fast = await readOpenPermissionRecords(candidateBaseUrl, AbortSignal.timeout(READ_TIMEOUT_MS));
    const matched = fast?.records.find((candidate) => candidate.id === input.requestId);
    if (matched) {
      baseUrl = candidateBaseUrl;
      record = matched;
    } else if (fast?.exhaustive) {
      return failure("ended");
    }
  }
  if (!baseUrl) {
    const broker = await readBroker(deps);
    if (!broker) return failure("unreachable");
    baseUrl = broker.baseUrl;
    record = broker.snapshot.collaborationRecords?.[input.requestId];
  }
  const permission = record ? openPermission(record) : null;
  if (!permission) return failure("ended");
  const decision =
    input.decision === "approve" ? "once"
    : input.decision === "always" ? "project"
    : "deny";
  try {
    await (deps.decide ?? decideScoutPermission)({
      requestId: input.requestId,
      version: permission.version,
      decision,
      via: "ios",
      baseUrl,
    });
    return { ok: true };
  } catch (error) {
    return decideFailure(error);
  }
}
