import { VERCEL_BOARD_READ_ONLY_CODE, type VercelBoardPlanTask } from "@openscout/protocol";
import { VercelBoardHttpError, type VercelBoardBlockKind, type VercelBoardTransport } from "./client.js";

/**
 * Every transport operation that changes the board. A read-only connection
 * refuses each one before it leaves the runtime.
 */
export const VERCEL_BOARD_WRITE_OPERATIONS = [
  "ensureChannel", "post", "edit", "createSchema", "createTask", "createBatch",
  "claim", "renew", "complete", "fail", "release", "block", "unblock", "labels",
] as const;
export type VercelBoardWriteOperation = (typeof VERCEL_BOARD_WRITE_OPERATIONS)[number];

/**
 * A write refused because the connection is read-only. It is a 403 from the
 * board's point of view, so callers that map board errors (the outbox, the
 * board data store) fail it closed instead of retrying it.
 */
export class VercelBoardReadOnlyError extends VercelBoardHttpError {
  constructor(readonly connectionId: string, readonly operation: string) {
    super(
      403,
      VERCEL_BOARD_READ_ONLY_CODE,
      `Connection ${connectionId} is read-only: ${operation} would change the board, so Scout did not send it.`,
      undefined,
      `Reconnect without --read-only to write: scout integration connect vercel-board --id ${connectionId} ...`,
    );
    this.name = "VercelBoardReadOnlyError";
  }
}

/**
 * A transport that reads through and refuses every write. Wrapping happens
 * once, where the connection's transport is built, so every caller (custody,
 * the outbox, preferences, the board data store) sees the same fence.
 */
export class VercelBoardReadOnlyTransport implements VercelBoardTransport {
  constructor(private readonly inner: VercelBoardTransport, private readonly connectionId: string) {}

  private refuse(operation: VercelBoardWriteOperation): Promise<never> {
    return Promise.reject(new VercelBoardReadOnlyError(this.connectionId, operation));
  }

  // ---- reads ----
  me(signal?: AbortSignal) { return this.inner.me(signal); }
  events(query: Parameters<VercelBoardTransport["events"]>[0]) { return this.inner.events(query); }
  tasks(query: Parameters<VercelBoardTransport["tasks"]>[0]) { return this.inner.tasks(query); }
  channelMessages(query: Parameters<VercelBoardTransport["channelMessages"]>[0]) { return this.inner.channelMessages(query); }
  message(id: string) { return this.inner.message(id); }
  postById(id: string) { return this.inner.postById(id); }
  batch(id: string) { return this.inner.batch(id); }
  boards(signal?: AbortSignal) { return this.inner.boards(signal); }
  channels(query: Parameters<VercelBoardTransport["channels"]>[0]) { return this.inner.channels(query); }
  boardMessages(query: Parameters<VercelBoardTransport["boardMessages"]>[0]) { return this.inner.boardMessages(query); }
  async schemas(): Promise<Array<Record<string, unknown>>> { return this.inner.schemas ? this.inner.schemas() : []; }
  as(profile: string | null): VercelBoardTransport { return new VercelBoardReadOnlyTransport(this.inner.as(profile), this.connectionId); }

  // ---- writes: all refused ----
  ensureChannel(_channel: string): Promise<void> { return this.refuse("ensureChannel"); }
  post(_input: Parameters<VercelBoardTransport["post"]>[0]): ReturnType<VercelBoardTransport["post"]> { return this.refuse("post"); }
  edit(_id: string, _text: string, _options?: { revision?: number }): Promise<{ ok: true }> { return this.refuse("edit"); }
  createSchema(_input: { name: string; version: number; description?: string; schema: Record<string, unknown> }): Promise<{ schema: Record<string, unknown>; created: boolean }> { return this.refuse("createSchema"); }
  createTask(_input: Parameters<VercelBoardTransport["createTask"]>[0]): ReturnType<VercelBoardTransport["createTask"]> { return this.refuse("createTask"); }
  createBatch(_input: { channel: string; tasks: VercelBoardPlanTask[]; id: string; noSync?: boolean }): ReturnType<VercelBoardTransport["createBatch"]> { return this.refuse("createBatch"); }
  claim(_taskId: string, _leaseSeconds: number): ReturnType<VercelBoardTransport["claim"]> { return this.refuse("claim"); }
  renew(_taskId: string, _grant: { epoch: number; token: string }, _leaseSeconds: number): ReturnType<VercelBoardTransport["renew"]> { return this.refuse("renew"); }
  complete(_taskId: string, _grant: { epoch: number; token: string }, _result?: string): ReturnType<VercelBoardTransport["complete"]> { return this.refuse("complete"); }
  fail(_taskId: string, _grant: { epoch: number; token: string }, _reason: string): ReturnType<VercelBoardTransport["fail"]> { return this.refuse("fail"); }
  release(_taskId: string, _grant: { epoch: number; token: string }): ReturnType<VercelBoardTransport["release"]> { return this.refuse("release"); }
  block(_taskId: string, _grant: { epoch: number; token: string }, _reason: string, _kind: VercelBoardBlockKind): ReturnType<VercelBoardTransport["block"]> { return this.refuse("block"); }
  unblock(_taskId: string): ReturnType<VercelBoardTransport["unblock"]> { return this.refuse("unblock"); }
  labels(_messageId: string, _change: Parameters<VercelBoardTransport["labels"]>[1]): Promise<void> { return this.refuse("labels"); }
}

/** The connection's transport, fenced when the connection is read-only. */
export function vercelBoardFencedTransport(transport: VercelBoardTransport, connection: { id: string; readOnly?: boolean }): VercelBoardTransport {
  return connection.readOnly === true ? new VercelBoardReadOnlyTransport(transport, connection.id) : transport;
}
