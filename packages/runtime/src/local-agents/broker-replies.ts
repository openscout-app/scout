import { FailedRunError } from "../failed-run-error.js";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  FlightRecord,
  InvocationRequest,
  MessageClass,
  MessageRecord,
  ScoutReplyContext,
} from "@openscout/protocol";
import { epochMs } from "@openscout/protocol";
import { DeliveryBlockedError } from "../delivery-blocked.js";
import { tmuxSessionAbsent } from "../system-probes/index.js";
import { invokeCodexAppServerAgent, sendCodexAppServerAgent } from "../codex-app-server.js";
import { resolveBrokerServiceConfig, resolveBrokerSocketPathForBaseUrl } from "../broker-process-manager.js";
import { requestScoutBrokerJson } from "../broker-api.js";
import { RequesterWaitTimeoutError } from "../requester-timeout.js";

interface BrokerSnapshotMessage {
  class?: MessageClass;
  actorId: string;
  body: string;
  createdAt: number;
  conversationId?: string;
  replyToMessageId?: string;
}

interface BrokerSnapshot {
  messages: Record<string, BrokerSnapshotMessage>;
}

function isBrokerSnapshotMessage(value: unknown): value is BrokerSnapshotMessage {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<BrokerSnapshotMessage>;
  return typeof candidate.actorId === "string"
    && typeof candidate.body === "string"
    && typeof candidate.createdAt === "number";
}

export function brokerSnapshotMessages(value: unknown): BrokerSnapshotMessage[] {
  if (!value || typeof value !== "object") return [];
  const messages = (value as { messages?: unknown }).messages;
  if (!messages || typeof messages !== "object" || Array.isArray(messages)) return [];
  return Object.values(messages).filter(isBrokerSnapshotMessage);
}

export function resolveBrokerUrl(): string {
  return resolveBrokerServiceConfig().brokerUrl;
}

function normalizeBrokerTimestamp(value: number): number {
  const ms = epochMs(value);
  return ms === null ? 0 : Math.floor(ms / 1000);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const REPLY_SNAPSHOT_FALLBACK_WINDOW_MS = 24 * 60 * 60 * 1_000;

export async function readBrokerReplySnapshot(input?: {
  agentRuntimeId?: string;
  invocation?: InvocationRequest;
  askedAt?: number;
  flightId?: string;
}): Promise<BrokerSnapshot> {
  const baseUrl = resolveBrokerUrl();
  const socketPath = resolveBrokerSocketPathForBaseUrl(baseUrl);
  // `askedAt` comes from `nowSeconds()` (epoch seconds), whereas `/v1/messages?since=`
  // compares against epoch milliseconds. Normalize to ms with the existing 1s skew buffer.
  const rawAnchor = typeof input?.askedAt === "number" && Number.isFinite(input.askedAt)
    ? input.askedAt
    : (typeof input?.invocation?.createdAt === "number" && Number.isFinite(input.invocation.createdAt)
        ? input.invocation.createdAt
        : undefined);
  const askedAtMs = rawAnchor !== undefined
    ? (rawAnchor >= 1_000_000_000_000 ? Math.floor(rawAnchor) : Math.floor(rawAnchor) * 1000)
    : undefined;
  const sinceMs = askedAtMs !== undefined ? Math.max(0, askedAtMs - 1000) : undefined;

  const MESSAGE_PAGE_LIMIT = 500;
  const buildMessagePath = (extra: Record<string, string>) => {
    const query = new URLSearchParams({ limit: String(MESSAGE_PAGE_LIMIT), ...extra });
    if (sinceMs !== undefined) query.set("since", String(sinceMs));
    return `/v1/messages?${query.toString()}`;
  };

  const convId = input?.invocation?.conversationId;
  const agentId = input?.agentRuntimeId;
  const messageQueries: Array<Promise<MessageRecord[]>> = [];
  if (convId) {
    messageQueries.push(
      requestScoutBrokerJson<MessageRecord[]>(baseUrl, buildMessagePath({ conversationId: convId }), { socketPath }),
    );
  }
  if (agentId) {
    messageQueries.push(
      requestScoutBrokerJson<MessageRecord[]>(baseUrl, buildMessagePath({ participantId: agentId }), { socketPath }),
    );
  }
  if (messageQueries.length === 0) {
    messageQueries.push(
      requestScoutBrokerJson<MessageRecord[]>(baseUrl, buildMessagePath({}), { socketPath }),
    );
  }

  const invocationId = input?.invocation?.id;
  const [messagePages, invocationPayload] = await Promise.all([
    Promise.all(messageQueries),
    invocationId
      ? requestScoutBrokerJson<{ flight?: FlightRecord | null }>(
          baseUrl,
          `/v1/invocations/${encodeURIComponent(invocationId)}`,
          { socketPath },
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  const flight = invocationPayload?.flight ?? null;

  // If a targeted page hit the 500-message ceiling, paginate Spine's `/v1/message`
  // collection cleanly so no valid reply is silently truncated, while preserving
  // the directly retrieved invocation flight and bounding by `fallbackSinceMs`.
  if (messagePages.some((page) => Array.isArray(page) && page.length >= MESSAGE_PAGE_LIMIT)) {
    const fallbackSinceMs = sinceMs !== undefined && sinceMs > 0
      ? sinceMs
      : Math.max(1, Date.now() - REPLY_SNAPSHOT_FALLBACK_WINDOW_MS);
    try {
      const spineMessages: Record<string, MessageRecord> = {};
      let before: string | undefined;
      const seenCursors = new Set<string>();
      for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
        const query = new URLSearchParams({ limit: String(MESSAGE_PAGE_LIMIT) });
        if (convId) query.set("conversationId", convId);
        if (before) query.set("before", before);
        const page = await requestScoutBrokerJson<{
          items?: Array<MessageRecord & { refOnly?: boolean }>;
          hasMore?: boolean;
          nextCursor?: string;
          nextBefore?: string;
        }>(baseUrl, `/v1/message?${query.toString()}`, { socketPath });
        const items = Array.isArray(page?.items) ? page.items : [];
        for (const raw of items) {
          if (!raw?.id) continue;
          if ((epochMs(raw.createdAt) ?? 0) < fallbackSinceMs) continue;
          let message: MessageRecord = raw;
          if (raw.refOnly) {
            const hydrated = await requestScoutBrokerJson<{ record?: MessageRecord }>(
              baseUrl,
              `/v1/message/${encodeURIComponent(raw.id)}?hydrate=1`,
              { socketPath },
            ).catch(() => null);
            if (hydrated?.record?.id === raw.id) {
              message = hydrated.record;
            }
          }
          spineMessages[message.id] = message;
        }
        if (!page?.hasMore) break;
        // Spine pages carry `nextCursor`; `nextBefore` is the pre-Spine name.
        const rawCursor = page.nextCursor ?? page.nextBefore;
        const nextCursor = typeof rawCursor === "string" ? rawCursor.trim() : "";
        if (!nextCursor || nextCursor === before || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        before = nextCursor;
      }
      return {
        messages: spineMessages,
        ...(flight ? { flights: { [flight.id]: flight } } : {}),
      } as unknown as BrokerSnapshot;
    } catch {
      if (!flight) {
        throw new Error("Bounded broker reply fallback read failed.");
      }
    }
  }

  const messages: Record<string, MessageRecord> = {};
  for (const page of messagePages) {
    if (!Array.isArray(page)) continue;
    for (const message of page) {
      messages[message.id] = message;
    }
  }
  return {
    messages,
    ...(flight ? { flights: { [flight.id]: flight } } : {}),
  } as unknown as BrokerSnapshot;
}

export function localAgentReplyFromSnapshot(
  snapshot: unknown,
  input: { agentRuntimeId: string; invocation: InvocationRequest; flightId: string; askedAt: number },
): string | null {
  const messages = brokerSnapshotMessages(snapshot)
    .filter((message) => normalizeBrokerTimestamp(message.createdAt) >= input.askedAt - 1)
    .sort((lhs, rhs) => normalizeBrokerTimestamp(rhs.createdAt) - normalizeBrokerTimestamp(lhs.createdAt));
  for (const message of messages) {
    if (message.class !== "agent") continue;
    if (message.actorId !== input.agentRuntimeId) continue;
    const answersRequest = Boolean(input.invocation.messageId && input.invocation.conversationId)
      && message.replyToMessageId === input.invocation.messageId
      && message.conversationId === input.invocation.conversationId;
    if (!answersRequest && !message.body.includes(`[ask:${input.flightId}]`)) continue;
    if (!message.body.trim()) continue;
    return stripLocalAgentReplyMetadata(message.body, input.flightId, input.invocation.requesterId);
  }
  // A remote-authority reply lives on the requester, not in this local message
  // collection. Its accepted reply completes our flight; release the executor
  // wait without requiring a second message copy or another harness turn.
  const flights = (snapshot as { flights?: Record<string, unknown> } | null)?.flights;
  if (flights && typeof flights === "object") {
    for (const value of Object.values(flights)) {
      const flight = value as { invocationId?: string; targetAgentId?: string; state?: string; output?: string; metadata?: { completedByBrokerReply?: boolean } } | null;
      if (flight?.invocationId !== input.invocation.id || flight.targetAgentId !== input.agentRuntimeId) continue;
      if (flight.state !== "completed" || flight.metadata?.completedByBrokerReply !== true || typeof flight.output !== "string" || !flight.output.trim()) continue;
      return stripLocalAgentReplyMetadata(flight.output, input.flightId, input.invocation.requesterId);
    }
  }
  return null;
}

export type CodexAppServerInvocationOptions = Parameters<typeof invokeCodexAppServerAgent>[0];
type CodexBrokerInvocationOptions = CodexAppServerInvocationOptions & {
  replyContext?: ScoutReplyContext | null;
};

function scoutReplyContextPath(runtimeDirectory: string): string {
  return join(runtimeDirectory, "scout-reply-context.json");
}

export function withScoutReplyContextEnvironment<T extends { runtimeDirectory: string; env?: Record<string, string | undefined> }>(
  options: T,
): T & { env: Record<string, string | undefined> } {
  return {
    ...options,
    env: {
      ...(options.env ?? {}),
      OPENSCOUT_REPLY_CONTEXT_FILE: scoutReplyContextPath(options.runtimeDirectory),
    },
  };
}

async function writeScoutReplyContextFile(
  runtimeDirectory: string,
  context: ScoutReplyContext | null,
): Promise<void> {
  const contextPath = scoutReplyContextPath(runtimeDirectory);
  if (!context) {
    await rm(contextPath, { force: true }).catch(() => undefined);
    return;
  }

  await mkdir(runtimeDirectory, { recursive: true });
  await writeFile(contextPath, `${JSON.stringify(context, null, 2)}\n`, "utf8");
}

export async function invokeCodexAppServerAgentForBroker(
  options: CodexBrokerInvocationOptions,
): Promise<Awaited<ReturnType<typeof invokeCodexAppServerAgent>>> {
  const { replyContext, ...transportOptions } = options;
  const wrappedOptions = withScoutReplyContextEnvironment(transportOptions);
  await writeScoutReplyContextFile(wrappedOptions.runtimeDirectory, replyContext ?? null);
  try {
    return await invokeCodexAppServerAgent(wrappedOptions);
  } finally {
    await writeScoutReplyContextFile(wrappedOptions.runtimeDirectory, null);
  }
}

export async function sendCodexAppServerAgentForBroker(
  options: CodexBrokerInvocationOptions,
): Promise<Awaited<ReturnType<typeof sendCodexAppServerAgent>>> {
  const { replyContext, ...transportOptions } = options;
  const wrappedOptions = withScoutReplyContextEnvironment(transportOptions);
  await writeScoutReplyContextFile(wrappedOptions.runtimeDirectory, replyContext ?? null);
  try {
    return await sendCodexAppServerAgent(wrappedOptions);
  } finally {
    await writeScoutReplyContextFile(wrappedOptions.runtimeDirectory, null);
  }
}

export function stripLocalAgentReplyMetadata(body: string, flightId: string, asker: string): string {
  return body
    .replace(new RegExp(`\\[ask:${escapeRegExp(flightId)}\\]`, "g"), "")
    .replace(new RegExp(`@${escapeRegExp(asker)}`, "g"), "")
    .trim();
}
const TMUX_REPLY_LIVENESS_INTERVAL_MS = 2_000;

/**
 * How long Scout waits for a session it continues itself. A worker asked to
 * reply through Scout can still do so after this wait ends. One whose answer
 * is read from its transcript cannot: nothing reads the transcript afterwards,
 * so the wait is the one an ask typed into an open session gets.
 */
export function continuedSessionReplyWaitSeconds(input: {
  timeoutMs?: number | null;
  transcriptRead: boolean;
  transcriptWaitMs: number;
}): number {
  const asked = input.timeoutMs ? Math.max(30, Math.floor(input.timeoutMs / 1000)) : 300;
  return input.transcriptRead ? Math.max(asked, Math.floor(input.transcriptWaitMs / 1000)) : asked;
}

export async function tmuxReplyExitError(session: string, agent: string, log: string,
  absent = tmuxSessionAbsent): Promise<string | null> {
  const activity = () => stat(log).then(info => ({ time: info.mtimeMs, size: info.size }),
    error => error.code === "ENOENT" ? { time: 0, size: 0 } : null);
  if (!await absent(session)) return null;
  const before = await activity();
  if (!before || Date.now() - before.time < TMUX_REPLY_LIVENESS_INTERVAL_MS) return null;
  await sleep(300);
  if (!await absent(session)) return null;
  const after = await activity();
  if (!after || before.time !== after.time || before.size !== after.size) return null;
  return `tmux session ${session} exited before ${agent} replied.`;
}

export async function waitForLocalAgentReply(input: {
  agentRuntimeId: string;
  invocation: InvocationRequest;
  flightId: string;
  askedAt: number;
  timeoutSeconds: number;
  exitedError?: () => Promise<string | null>;
  /** The harness is alive but will never reply (for example, logged out). */
  blockedError?: () => Promise<DeliveryBlockedError | null>;
  readSnapshot?: () => Promise<unknown>;
  permissionWait?: () => Promise<boolean>;
  /** The answer as the session's own transcript records it, once its turn has ended. */
  transcriptReply?: () => Promise<string | null>;
}): Promise<string> {
  let deadline = Date.now() + input.timeoutSeconds * 1000;
  let nextLivenessCheckAt = Date.now() + TMUX_REPLY_LIVENESS_INTERVAL_MS;
  let nextBlockedCheckAt = Date.now() + TMUX_REPLY_LIVENESS_INTERVAL_MS;
  while (Date.now() <= deadline) {
    // One slow snapshot read on a busy runtime is not the agent failing; skip
    // this poll and let the deadline bound the wait.
    const snapshot = await (
      input.readSnapshot
        ? input.readSnapshot()
        : readBrokerReplySnapshot({
            agentRuntimeId: input.agentRuntimeId,
            invocation: input.invocation,
            askedAt: input.askedAt,
            flightId: input.flightId,
          })
    ).catch(() => null);
    const output = snapshot ? localAgentReplyFromSnapshot(snapshot, input) : null;
    if (output !== null) return output;
    if (input.transcriptReply) {
      const answer = await input.transcriptReply().catch((error) => {
        // A transcript that cannot be read is skipped; a turn that ended without an answer is not.
        if (error instanceof DeliveryBlockedError) throw error;
        return null;
      });
      if (answer !== null) return answer;
    }

    if (input.permissionWait) {
      const pausedAt = Date.now();
      if (await input.permissionWait()) deadline += Date.now() - pausedAt;
    }
    if (input.exitedError && Date.now() >= nextLivenessCheckAt) {
      nextLivenessCheckAt = Date.now() + TMUX_REPLY_LIVENESS_INTERVAL_MS;
      const exited = await input.exitedError();
      if (exited) throw new FailedRunError("endpoint_lost", exited);
    }
    if (input.blockedError && Date.now() >= nextBlockedCheckAt) {
      nextBlockedCheckAt = Date.now() + TMUX_REPLY_LIVENESS_INTERVAL_MS;
      const blocked = await input.blockedError();
      if (blocked) throw blocked;
    }

    await sleep(500);
  }

  throw new RequesterWaitTimeoutError({
    label: input.agentRuntimeId,
    timeoutMs: input.timeoutSeconds * 1000,
  });
}
