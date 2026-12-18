import { randomBytes, randomUUID } from "node:crypto";
import type { VercelBoardPlanTask, VercelBoardTaskState } from "@openscout/protocol";
import type { ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import {
  VERCEL_BOARD_PROTOCOL_BOARD_ID,
  VercelBoardHttpError,
  type VercelBoardBlockKind,
  type VercelBoardBoardRef,
  type VercelBoardChannelRef,
  type VercelBoardClaimGrant,
  type VercelBoardMe,
  type VercelBoardTransport,
} from "../vercel-board/client.js";
import type { VercelBoardWireEvent, VercelBoardWireMessage, VercelBoardWireTask } from "../vercel-board/wire.js";

/**
 * Provider-neutral Board Data Store transport interface.
 * Identical to `VercelBoardTransport` so local embedded SQLite, Scout Cloud
 * (`protocol`), and BYO Vercel Board (`vercel_api`) are 100% interchangeable.
 */
export type BoardStoreTransport = VercelBoardTransport;

export interface LocalBoardStoreTransportOptions {
  database: ControlPlaneSqliteTransactionalDatabase;
  principal: string;
  profile?: string | null;
  defaultBoardName?: string;
  now?: () => number;
}

const LOCAL_BOARD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS local_board_channels (
  channel TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_board_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  client_id TEXT UNIQUE,
  channel TEXT NOT NULL,
  text TEXT NOT NULL,
  re TEXT,
  reply_to TEXT,
  labels_json TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  no_sync INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  actor TEXT NOT NULL,
  principal TEXT NOT NULL,
  profile TEXT,
  task_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_local_board_messages_channel_seq
  ON local_board_messages (channel, seq);

CREATE TABLE IF NOT EXISTS local_board_claims (
  task_id TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL,
  token TEXT NOT NULL,
  actor TEXT NOT NULL,
  until INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_board_batches (
  batch_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  message_ids_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_board_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  message_id TEXT,
  actor_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_local_board_events_channel_seq
  ON local_board_events (channel, seq);
`;

type MessageRow = {
  seq: number;
  id: string;
  client_id: string | null;
  channel: string;
  text: string;
  re: string | null;
  reply_to: string | null;
  labels_json: string;
  deleted: number;
  no_sync: number;
  created_at: number;
  edited_at: number | null;
  version: number;
  revision: number;
  actor: string;
  principal: string;
  profile: string | null;
  task_json: string | null;
};

type ClaimRow = {
  task_id: string;
  epoch: number;
  token: string;
  actor: string;
  until: number;
};

type EventRow = {
  seq: number;
  channel: string;
  type: string;
  created_at: number;
  payload_json: string;
  message_id: string | null;
  actor_id: string | null;
};

interface SharedWaiters {
  waiters: Set<() => void>;
}

function actorOf(principal: string, profile: string | null): string {
  return profile ? `${principal}+${profile}` : principal;
}

function normalizeChannel(channel: string): string {
  const trimmed = channel.trim().replace(/^#+/, "");
  if (!trimmed || trimmed.length > 128 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new VercelBoardHttpError(400, "invalid_channel", "Channel name must be 1..128 printable characters.");
  }
  return trimmed;
}

function parseTask(raw: string | null): VercelBoardWireTask | undefined {
  if (!raw) return undefined;
  return JSON.parse(raw) as VercelBoardWireTask;
}

function parseLabels(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function toWireMessage(row: MessageRow): VercelBoardWireMessage {
  const task = parseTask(row.task_json);
  return {
    id: row.id,
    channel: row.channel,
    text: row.text,
    re: row.re,
    ...(row.reply_to !== null ? { replyTo: row.reply_to } : {}),
    labels: parseLabels(row.labels_json),
    deleted: row.deleted !== 0,
    noSync: row.no_sync !== 0,
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.edited_at !== null ? { editedAt: new Date(row.edited_at).toISOString() } : {}),
    version: row.version,
    revision: row.revision,
    by: { actor: row.actor, principal: row.principal, profile: row.profile },
    ...(task ? { task } : {}),
  };
}

/**
 * Embedded SQLite implementation of `BoardStoreTransport` (`VercelBoardTransport`).
 *
 * Gives Scout a zero-setup, offline-first local Board data store backed by the
 * runtime's own SQLite database, with atomic task claims, monotonic epochs,
 * dependency unblocking (`needs`), idempotent posts/batches, and ordered event
 * cursors — using the exact same contract as Scout Cloud and Vercel Board.
 */
export class LocalBoardStoreTransport implements BoardStoreTransport {
  private readonly database: ControlPlaneSqliteTransactionalDatabase;
  private readonly principal: string;
  private readonly profile: string | null;
  private readonly defaultBoardName: string;
  private readonly now: () => number;
  private readonly shared: SharedWaiters;

  constructor(options: LocalBoardStoreTransportOptions, shared?: SharedWaiters) {
    this.database = options.database;
    this.principal = options.principal.trim() || "local:user:operator";
    this.profile = options.profile ?? null;
    this.defaultBoardName = options.defaultBoardName ?? "Scout Local Board";
    this.now = options.now ?? Date.now;
    this.shared = shared ?? { waiters: new Set() };
    this.database.exec(LOCAL_BOARD_SCHEMA_SQL);
  }

  as(profile: string | null): BoardStoreTransport {
    return new LocalBoardStoreTransport(
      {
        database: this.database,
        principal: this.principal,
        profile,
        defaultBoardName: this.defaultBoardName,
        now: this.now,
      },
      this.shared,
    );
  }

  private currentActor(): string {
    return actorOf(this.principal, this.profile);
  }

  private notifyWaiters(): void {
    for (const wake of [...this.shared.waiters]) {
      this.shared.waiters.delete(wake);
      wake();
    }
  }

  private ensureChannelSync(channel: string): string {
    const clean = normalizeChannel(channel);
    this.database
      .query("INSERT OR IGNORE INTO local_board_channels (channel, created_at) VALUES (?, ?)")
      .run(clean, this.now());
    return clean;
  }

  private appendEvent(channel: string, type: string, payload: Record<string, unknown>, messageId: string | null): void {
    this.database
      .query(
        "INSERT INTO local_board_events (channel, type, created_at, payload_json, message_id, actor_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(channel, type, this.now(), JSON.stringify(payload), messageId, this.currentActor());
  }

  private readMessageRow(id: string): MessageRow | null {
    return this.database.query<MessageRow>("SELECT * FROM local_board_messages WHERE id = ?").get(id);
  }

  private readByClientId(clientId: string): MessageRow | null {
    return this.database.query<MessageRow>("SELECT * FROM local_board_messages WHERE client_id = ?").get(clientId);
  }

  private expireStaleClaimIfNeeded(row: MessageRow, nowMs: number): MessageRow {
    const task = parseTask(row.task_json);
    if (!task || task.state !== "claimed") return row;
    const claim = this.database.query<ClaimRow>("SELECT * FROM local_board_claims WHERE task_id = ?").get(row.id);
    if (!claim || claim.until > nowMs) return row;
    const updatedTask: VercelBoardWireTask = { ...task, state: "ready", claim: null };
    const nextVersion = row.version + 1;
    this.database.query("DELETE FROM local_board_claims WHERE task_id = ?").run(row.id);
    this.database
      .query("UPDATE local_board_messages SET task_json = ?, version = ? WHERE id = ?")
      .run(JSON.stringify(updatedTask), nextVersion, row.id);
    this.appendEvent(row.channel, "task.expired", { taskId: row.id, epoch: task.epoch }, row.id);
    return this.readMessageRow(row.id) ?? row;
  }

  private unblockDependents(completedTaskId: string): void {
    const waitingRows = this.database
      .query<MessageRow>("SELECT * FROM local_board_messages WHERE task_json IS NOT NULL")
      .all();
    for (const candidate of waitingRows) {
      const task = parseTask(candidate.task_json);
      if (!task || task.state !== "waiting" || !task.needs.includes(completedTaskId)) continue;
      const allCompleted = task.needs.every((depId) => {
        const depRow = this.readMessageRow(depId);
        const depTask = depRow ? parseTask(depRow.task_json) : undefined;
        return depTask?.state === "completed";
      });
      if (!allCompleted) continue;
      const nextTask: VercelBoardWireTask = { ...task, state: "ready" };
      this.database
        .query("UPDATE local_board_messages SET task_json = ?, version = version + 1 WHERE id = ?")
        .run(JSON.stringify(nextTask), candidate.id);
      this.appendEvent(candidate.channel, "task.ready", { taskId: candidate.id, unblockedBy: completedTaskId }, candidate.id);
    }
  }

  async me(): Promise<VercelBoardMe> {
    return {
      actor: this.currentActor(),
      principal: this.principal,
      profile: this.profile,
      expiresAt: null,
    };
  }

  async ensureChannel(channel: string): Promise<void> {
    this.ensureChannelSync(channel);
  }

  async boards(): Promise<VercelBoardBoardRef[]> {
    return [
      {
        id: VERCEL_BOARD_PROTOCOL_BOARD_ID,
        name: this.defaultBoardName,
        isDefault: true,
        connected: true,
      },
    ];
  }

  async channels(query: { board: string; prefix?: string; after?: string; limit?: number }): Promise<{ channels: VercelBoardChannelRef[]; next: string | null }> {
    const limit = Math.max(1, Math.min(500, query.limit ?? 200));
    const rows = this.database
      .query<{ channel: string }>("SELECT channel FROM local_board_channels ORDER BY channel ASC")
      .all();
    const filtered = rows
      .map((r) => r.channel)
      .filter((ch) => (!query.prefix || ch.startsWith(query.prefix)) && (!query.after || ch > query.after));
    const slice = filtered.slice(0, limit);
    const next = filtered.length > limit ? slice[slice.length - 1] ?? null : null;
    const out: VercelBoardChannelRef[] = slice.map((channel) => {
      const counts = this.database
        .query<{ messages: number; threads: number; last_seq: number | null }>(
          "SELECT COUNT(*) AS messages, SUM(CASE WHEN re IS NULL THEN 1 ELSE 0 END) AS threads, MAX(seq) AS last_seq FROM local_board_messages WHERE channel = ? AND deleted = 0",
        )
        .get(channel);
      return {
        channel,
        messages: counts?.messages ?? 0,
        threads: counts?.threads ?? 0,
        ...(counts?.last_seq ? { lastIndex: counts.last_seq } : {}),
      };
    });
    return { channels: out, next };
  }

  async channelMessages(query: { channel: string; after?: string; limit?: number }): Promise<{ messages: VercelBoardWireMessage[]; cursor: string | null }> {
    const channel = normalizeChannel(query.channel);
    const limit = Math.max(1, Math.min(500, query.limit ?? 100));
    const afterSeq = query.after && /^\d+$/.test(query.after) ? Number(query.after) : null;
    const rows =
      afterSeq !== null
        ? this.database
            .query<MessageRow>(
              "SELECT * FROM local_board_messages WHERE channel = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
            )
            .all(channel, afterSeq, limit)
        : this.database
            .query<MessageRow>(
              "SELECT * FROM (SELECT * FROM local_board_messages WHERE channel = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC",
            )
            .all(channel, limit);
    const nowMs = this.now();
    const freshRows = rows.map((row) => this.expireStaleClaimIfNeeded(row, nowMs));
    const last = freshRows[freshRows.length - 1];
    return {
      messages: freshRows.map(toWireMessage),
      cursor: last ? String(last.seq) : query.after ?? null,
    };
  }

  async boardMessages(query: { board: string; channel: string; limit?: number }): Promise<{ messages: VercelBoardWireMessage[]; cursor: string | null }> {
    return this.channelMessages({ channel: query.channel, limit: query.limit });
  }

  async message(id: string): Promise<VercelBoardWireMessage | null> {
    const row = this.readMessageRow(id);
    if (!row) return null;
    return toWireMessage(this.expireStaleClaimIfNeeded(row, this.now()));
  }

  async postById(id: string): Promise<VercelBoardWireMessage | null> {
    const row = this.readByClientId(id) ?? this.readMessageRow(id);
    return row ? toWireMessage(row) : null;
  }

  async post(input: { channel?: string; re?: string; text: string; labels?: Record<string, string>; id: string; noSync?: boolean }): Promise<VercelBoardWireMessage> {
    const text = input.text.trim();
    if (!text) throw new VercelBoardHttpError(400, "empty_text", "Message text cannot be empty.");
    const clientId = input.id.trim();
    if (!clientId) throw new VercelBoardHttpError(400, "missing_id", "Idempotency id is required.");

    const result = this.database.transaction(() => {
      const existing = this.readByClientId(clientId);
      if (existing) return toWireMessage(existing);

      let channel = input.channel ? normalizeChannel(input.channel) : "";
      let rootRe: string | null = null;
      let replyTo: string | null = null;
      if (input.re) {
        const parent = this.readMessageRow(input.re);
        if (!parent) throw new VercelBoardHttpError(404, "message_not_found", `Parent message ${input.re} not found.`);
        channel = parent.channel;
        rootRe = parent.re ?? parent.id;
        replyTo = parent.id;
      }
      if (!channel) throw new VercelBoardHttpError(400, "channel_required", "Provide channel or re.");
      this.ensureChannelSync(channel);

      const messageId = `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const createdAt = this.now();
      const labels = input.labels ?? {};
      this.database
        .query(
          `INSERT INTO local_board_messages
            (id, client_id, channel, text, re, reply_to, labels_json, deleted, no_sync, created_at, version, revision, actor, principal, profile, task_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, 1, ?, ?, ?, NULL)`,
        )
        .run(
          messageId,
          clientId,
          channel,
          text,
          rootRe,
          replyTo,
          JSON.stringify(labels),
          input.noSync === false ? 0 : 1,
          createdAt,
          this.currentActor(),
          this.principal,
          this.profile,
        );
      this.appendEvent(channel, "message.created", { messageId, channel, re: rootRe }, messageId);
      const inserted = this.readMessageRow(messageId)!;
      return toWireMessage(inserted);
    })();

    this.notifyWaiters();
    return result;
  }

  async edit(id: string, text: string, options?: { revision?: number }): Promise<{ ok: true }> {
    const trimmed = text.trim();
    if (!trimmed) throw new VercelBoardHttpError(400, "empty_text", "Edited text cannot be empty.");
    this.database.transaction(() => {
      const row = this.readMessageRow(id);
      if (!row || row.deleted) throw new VercelBoardHttpError(404, "message_not_found", `Message ${id} not found.`);
      if (options?.revision !== undefined && row.revision !== options.revision) {
        throw new VercelBoardHttpError(409, "revision_conflict", `Expected revision ${options.revision}, found ${row.revision}.`);
      }
      this.database
        .query("UPDATE local_board_messages SET text = ?, edited_at = ?, version = version + 1, revision = revision + 1 WHERE id = ?")
        .run(trimmed, this.now(), id);
      this.appendEvent(row.channel, "message.edited", { messageId: id }, id);
    })();
    this.notifyWaiters();
    return { ok: true };
  }

  async labels(messageId: string, change: { set?: Record<string, string>; unset?: string[]; if?: Record<string, string | null> }): Promise<void> {
    this.database.transaction(() => {
      const row = this.readMessageRow(messageId);
      if (!row || row.deleted) throw new VercelBoardHttpError(404, "message_not_found", `Message ${messageId} not found.`);
      const current = parseLabels(row.labels_json);
      if (change.if) {
        for (const [k, expected] of Object.entries(change.if)) {
          const actual = Object.prototype.hasOwnProperty.call(current, k) ? current[k] : null;
          if (actual !== expected) {
            throw new VercelBoardHttpError(409, "label_condition_failed", `Label precondition failed on ${k}.`);
          }
        }
      }
      if (change.set) {
        for (const [k, v] of Object.entries(change.set)) current[k] = v;
      }
      if (change.unset) {
        for (const k of change.unset) delete current[k];
      }
      this.database
        .query("UPDATE local_board_messages SET labels_json = ?, version = version + 1 WHERE id = ?")
        .run(JSON.stringify(current), messageId);
      this.appendEvent(row.channel, "message.labels_updated", { messageId }, messageId);
    })();
    this.notifyWaiters();
  }

  async tasks(query: { channel: string; state?: string; after?: string; limit?: number }): Promise<{ tasks: VercelBoardWireMessage[]; cursor: string | null }> {
    const channel = normalizeChannel(query.channel);
    const limit = Math.max(1, Math.min(500, query.limit ?? 100));
    const afterSeq = query.after && /^\d+$/.test(query.after) ? Number(query.after) : 0;
    const rows = this.database
      .query<MessageRow>(
        "SELECT * FROM local_board_messages WHERE channel = ? AND task_json IS NOT NULL AND deleted = 0 AND seq > ? ORDER BY seq ASC",
      )
      .all(channel, afterSeq);
    const nowMs = this.now();
    const matching = rows
      .map((row) => this.expireStaleClaimIfNeeded(row, nowMs))
      .map((row) => ({ seq: row.seq, task: toWireMessage(row) }))
      .filter(({ task }) => !query.state || task.task?.state === query.state);
    const page = matching.slice(0, limit);
    // A cut page resumes after its last task. A complete one skips every row it read.
    const last = matching.length > limit ? page[page.length - 1] : rows[rows.length - 1];
    return { tasks: page.map(({ task }) => task), cursor: last ? String(last.seq) : query.after ?? null };
  }

  async createTask(input: { channel: string; text: string; labels?: Record<string, string>; id: string; needs?: string[]; noSync?: boolean }): Promise<VercelBoardWireMessage> {
    const text = input.text.trim();
    if (!text) throw new VercelBoardHttpError(400, "empty_text", "Task text cannot be empty.");
    const clientId = input.id.trim();
    if (!clientId) throw new VercelBoardHttpError(400, "missing_id", "Idempotency id is required.");
    const channel = normalizeChannel(input.channel);

    const created = this.database.transaction(() => {
      const existing = this.readByClientId(clientId);
      if (existing) return toWireMessage(existing);
      this.ensureChannelSync(channel);
      const needs = [...new Set((input.needs ?? []).map((n) => n.trim()).filter(Boolean))];
      const initialState: VercelBoardTaskState = needs.every((depId) => {
        const depRow = this.readMessageRow(depId);
        const depTask = depRow ? parseTask(depRow.task_json) : undefined;
        return depTask?.state === "completed";
      })
        ? "ready"
        : "waiting";
      const taskId = `tsk_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const labels = { ...(input.labels ?? {}) };
      const roleFor = labels.for ?? null;
      const task: VercelBoardWireTask = {
        state: initialState,
        owner: this.principal,
        by: this.currentActor(),
        for: roleFor,
        needs,
        epoch: 0,
        claim: null,
        blocked: null,
        result: null,
        reason: null,
      };
      this.database
        .query(
          `INSERT INTO local_board_messages
            (id, client_id, channel, text, re, reply_to, labels_json, deleted, no_sync, created_at, version, revision, actor, principal, profile, task_json)
           VALUES (?, ?, ?, ?, NULL, NULL, ?, 0, ?, ?, 1, 1, ?, ?, ?, ?)`,
        )
        .run(
          taskId,
          clientId,
          channel,
          text,
          JSON.stringify(labels),
          input.noSync === false ? 0 : 1,
          this.now(),
          this.currentActor(),
          this.principal,
          this.profile,
          JSON.stringify(task),
        );
      this.appendEvent(channel, "task.created", { taskId, state: initialState }, taskId);
      return toWireMessage(this.readMessageRow(taskId)!);
    })();

    this.notifyWaiters();
    return created;
  }

  async batch(id: string): Promise<VercelBoardWireMessage[] | null> {
    const row = this.database
      .query<{ message_ids_json: string }>("SELECT message_ids_json FROM local_board_batches WHERE batch_id = ?")
      .get(id);
    if (!row) return null;
    const ids = JSON.parse(row.message_ids_json) as string[];
    return ids.map((mid) => this.readMessageRow(mid)).filter((r): r is MessageRow => Boolean(r)).map(toWireMessage);
  }

  async createBatch(input: { channel: string; tasks: VercelBoardPlanTask[]; id: string; noSync?: boolean }): Promise<VercelBoardWireMessage[]> {
    const channel = normalizeChannel(input.channel);
    const batchId = input.id.trim();
    if (!batchId) throw new VercelBoardHttpError(400, "missing_id", "Batch id is required.");
    const existing = await this.batch(batchId);
    if (existing) return existing;

    const created = this.database.transaction(() => {
      this.ensureChannelSync(channel);
      const keyToId = new Map<string, string>();
      const ids: string[] = [];
      for (const spec of input.tasks) {
        const taskId = `tsk_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        if (spec.key) keyToId.set(spec.key, taskId);
        ids.push(taskId);
      }
      const messages: VercelBoardWireMessage[] = [];
      for (let i = 0; i < input.tasks.length; i++) {
        const spec = input.tasks[i]!;
        const taskId = ids[i]!;
        const resolvedNeeds = (spec.needs ?? []).map((n) =>
          typeof n === "string" ? (keyToId.get(n) ?? n) : (keyToId.get(n.key) ?? n.key),
        );
        const state: VercelBoardTaskState = resolvedNeeds.length === 0 ? "ready" : "waiting";
        const labels = { ...(spec.labels ?? {}), ...(spec.for ? { for: spec.for } : {}) };
        const task: VercelBoardWireTask = {
          state,
          owner: this.principal,
          by: this.currentActor(),
          for: spec.for ?? null,
          needs: resolvedNeeds,
          epoch: 0,
          claim: null,
          blocked: null,
          result: null,
          reason: null,
        };
        this.database
          .query(
            `INSERT INTO local_board_messages
              (id, client_id, channel, text, re, reply_to, labels_json, deleted, no_sync, created_at, version, revision, actor, principal, profile, task_json)
             VALUES (?, ?, ?, ?, NULL, NULL, ?, 0, ?, ?, 1, 1, ?, ?, ?, ?)`,
          )
          .run(
            taskId,
            `${batchId}:${i}`,
            channel,
            spec.text,
            JSON.stringify(labels),
            input.noSync === false ? 0 : 1,
            this.now(),
            this.currentActor(),
            this.principal,
            this.profile,
            JSON.stringify(task),
          );
        this.appendEvent(channel, "task.created", { taskId, state, batchId }, taskId);
        messages.push(toWireMessage(this.readMessageRow(taskId)!));
      }
      this.database
        .query("INSERT INTO local_board_batches (batch_id, channel, message_ids_json, created_at) VALUES (?, ?, ?, ?)")
        .run(batchId, channel, JSON.stringify(ids), this.now());
      return messages;
    })();

    this.notifyWaiters();
    return created;
  }

  async claim(taskId: string, leaseSeconds: number): Promise<{ task: VercelBoardWireMessage; claim: VercelBoardClaimGrant }> {
    const safeLease = Math.max(10, Math.min(3600, Math.floor(leaseSeconds)));
    const result = this.database.transaction(() => {
      const raw = this.readMessageRow(taskId);
      if (!raw || raw.deleted) throw new VercelBoardHttpError(404, "task_not_found", `Task ${taskId} not found.`);
      const row = this.expireStaleClaimIfNeeded(raw, this.now());
      const task = parseTask(row.task_json);
      if (!task) throw new VercelBoardHttpError(400, "not_a_task", `Message ${taskId} is not a task.`);
      if (task.state !== "ready") {
        throw new VercelBoardHttpError(409, "task_not_claimable", `Task ${taskId} is in state ${task.state}, not ready.`);
      }
      if (task.for && this.profile !== task.for) {
        throw new VercelBoardHttpError(403, "role_mismatch", `Task ${taskId} is reserved for role ${task.for}.`);
      }
      const nextEpoch = task.epoch + 1;
      const until = this.now() + safeLease * 1000;
      const token = randomBytes(24).toString("hex");
      const actor = this.currentActor();
      const nextTask: VercelBoardWireTask = {
        ...task,
        state: "claimed",
        epoch: nextEpoch,
        claim: { actor, until: new Date(until).toISOString() },
        blocked: null,
      };
      this.database
        .query("INSERT OR REPLACE INTO local_board_claims (task_id, epoch, token, actor, until) VALUES (?, ?, ?, ?, ?)")
        .run(taskId, nextEpoch, token, actor, until);
      this.database
        .query("UPDATE local_board_messages SET task_json = ?, version = version + 1 WHERE id = ?")
        .run(JSON.stringify(nextTask), taskId);
      this.appendEvent(row.channel, "task.claimed", { taskId, epoch: nextEpoch, actor }, taskId);
      return {
        task: toWireMessage(this.readMessageRow(taskId)!),
        claim: { epoch: nextEpoch, token, until },
      };
    })();

    this.notifyWaiters();
    return result;
  }

  private assertActiveGrant(taskId: string, grant: { epoch: number; token: string }): { row: MessageRow; task: VercelBoardWireTask; claim: ClaimRow } {
    const raw = this.readMessageRow(taskId);
    if (!raw || raw.deleted) throw new VercelBoardHttpError(404, "task_not_found", `Task ${taskId} not found.`);
    const row = this.expireStaleClaimIfNeeded(raw, this.now());
    const task = parseTask(row.task_json);
    if (!task) throw new VercelBoardHttpError(400, "not_a_task", `Message ${taskId} is not a task.`);
    const claim = this.database.query<ClaimRow>("SELECT * FROM local_board_claims WHERE task_id = ?").get(taskId);
    if (!claim || task.state !== "claimed" || claim.epoch !== grant.epoch || claim.token !== grant.token) {
      throw new VercelBoardHttpError(409, "claim_lost", `Claim grant for ${taskId} is no longer valid.`);
    }
    return { row, task, claim };
  }

  async renew(taskId: string, grant: { epoch: number; token: string }, leaseSeconds: number): Promise<{ task: VercelBoardWireMessage; until: number }> {
    const safeLease = Math.max(10, Math.min(3600, Math.floor(leaseSeconds)));
    const result = this.database.transaction(() => {
      const { row, task, claim } = this.assertActiveGrant(taskId, grant);
      const until = this.now() + safeLease * 1000;
      const nextTask: VercelBoardWireTask = {
        ...task,
        claim: { actor: claim.actor, until: new Date(until).toISOString() },
      };
      this.database.query("UPDATE local_board_claims SET until = ? WHERE task_id = ?").run(until, taskId);
      this.database
        .query("UPDATE local_board_messages SET task_json = ?, version = version + 1 WHERE id = ?")
        .run(JSON.stringify(nextTask), taskId);
      this.appendEvent(row.channel, "task.renewed", { taskId, epoch: grant.epoch }, taskId);
      return { task: toWireMessage(this.readMessageRow(taskId)!), until };
    })();
    this.notifyWaiters();
    return result;
  }

  async complete(taskId: string, grant: { epoch: number; token: string }, resultText?: string): Promise<VercelBoardWireMessage> {
    const updated = this.database.transaction(() => {
      const { row, task } = this.assertActiveGrant(taskId, grant);
      const nextTask: VercelBoardWireTask = {
        ...task,
        state: "completed",
        claim: null,
        blocked: null,
        result: resultText ?? null,
      };
      this.database.query("DELETE FROM local_board_claims WHERE task_id = ?").run(taskId);
      this.database
        .query("UPDATE local_board_messages SET task_json = ?, version = version + 1 WHERE id = ?")
        .run(JSON.stringify(nextTask), taskId);
      this.appendEvent(row.channel, "task.completed", { taskId, epoch: grant.epoch }, taskId);
      this.unblockDependents(taskId);
      return toWireMessage(this.readMessageRow(taskId)!);
    })();
    this.notifyWaiters();
    return updated;
  }

  async fail(taskId: string, grant: { epoch: number; token: string }, reason: string): Promise<VercelBoardWireMessage> {
    const updated = this.database.transaction(() => {
      const { row, task } = this.assertActiveGrant(taskId, grant);
      const nextTask: VercelBoardWireTask = {
        ...task,
        state: "failed",
        claim: null,
        blocked: null,
        reason,
      };
      this.database.query("DELETE FROM local_board_claims WHERE task_id = ?").run(taskId);
      this.database
        .query("UPDATE local_board_messages SET task_json = ?, version = version + 1 WHERE id = ?")
        .run(JSON.stringify(nextTask), taskId);
      this.appendEvent(row.channel, "task.failed", { taskId, epoch: grant.epoch, reason }, taskId);
      return toWireMessage(this.readMessageRow(taskId)!);
    })();
    this.notifyWaiters();
    return updated;
  }

  async release(taskId: string, grant: { epoch: number; token: string }): Promise<VercelBoardWireMessage> {
    const updated = this.database.transaction(() => {
      const { row, task } = this.assertActiveGrant(taskId, grant);
      const nextTask: VercelBoardWireTask = {
        ...task,
        state: "ready",
        claim: null,
      };
      this.database.query("DELETE FROM local_board_claims WHERE task_id = ?").run(taskId);
      this.database
        .query("UPDATE local_board_messages SET task_json = ?, version = version + 1 WHERE id = ?")
        .run(JSON.stringify(nextTask), taskId);
      this.appendEvent(row.channel, "task.released", { taskId, epoch: grant.epoch }, taskId);
      return toWireMessage(this.readMessageRow(taskId)!);
    })();
    this.notifyWaiters();
    return updated;
  }

  async block(taskId: string, grant: { epoch: number; token: string }, reason: string, kind: VercelBoardBlockKind): Promise<VercelBoardWireMessage> {
    const updated = this.database.transaction(() => {
      const { row, task } = this.assertActiveGrant(taskId, grant);
      const nextTask: VercelBoardWireTask = {
        ...task,
        state: "blocked",
        claim: null,
        blocked: { kind: kind === "awaiting_approval" ? "approval" : kind, reason },
      };
      this.database.query("DELETE FROM local_board_claims WHERE task_id = ?").run(taskId);
      this.database
        .query("UPDATE local_board_messages SET task_json = ?, version = version + 1 WHERE id = ?")
        .run(JSON.stringify(nextTask), taskId);
      this.appendEvent(row.channel, "task.blocked", { taskId, epoch: grant.epoch, kind, reason }, taskId);
      return toWireMessage(this.readMessageRow(taskId)!);
    })();
    this.notifyWaiters();
    return updated;
  }

  async unblock(taskId: string): Promise<VercelBoardWireMessage> {
    const updated = this.database.transaction(() => {
      const row = this.readMessageRow(taskId);
      if (!row || row.deleted) throw new VercelBoardHttpError(404, "task_not_found", `Task ${taskId} not found.`);
      const task = parseTask(row.task_json);
      if (!task || task.state !== "blocked") {
        throw new VercelBoardHttpError(409, "task_not_blocked", `Task ${taskId} is not blocked.`);
      }
      const nextTask: VercelBoardWireTask = { ...task, state: "ready", blocked: null };
      this.database
        .query("UPDATE local_board_messages SET task_json = ?, version = version + 1 WHERE id = ?")
        .run(JSON.stringify(nextTask), taskId);
      this.appendEvent(row.channel, "task.unblocked", { taskId }, taskId);
      return toWireMessage(this.readMessageRow(taskId)!);
    })();
    this.notifyWaiters();
    return updated;
  }

  private readEventsSince(channel: string | undefined, afterSeq: number): { events: VercelBoardWireEvent[]; cursor: string } {
    const cleanChannel = channel ? normalizeChannel(channel) : undefined;
    const rows = cleanChannel
      ? this.database
          .query<EventRow>("SELECT * FROM local_board_events WHERE channel = ? AND seq > ? ORDER BY seq ASC LIMIT 200")
          .all(cleanChannel, afterSeq)
      : this.database
          .query<EventRow>("SELECT * FROM local_board_events WHERE seq > ? ORDER BY seq ASC LIMIT 200")
          .all(afterSeq);
    const events: VercelBoardWireEvent[] = rows.map((row) => {
      const msgRow = row.message_id ? this.readMessageRow(row.message_id) : null;
      return {
        cursor: String(row.seq),
        type: row.type,
        createdAt: new Date(row.created_at).toISOString(),
        payload: JSON.parse(row.payload_json) as Record<string, unknown>,
        ...(msgRow ? { message: toWireMessage(msgRow) } : {}),
        ...(row.actor_id ? { actor: { id: row.actor_id } } : {}),
      };
    });
    const maxSeqRow = this.database.query<{ max_seq: number | null }>("SELECT MAX(seq) AS max_seq FROM local_board_events").get();
    const cursor = events.length > 0 ? events[events.length - 1]!.cursor : String(maxSeqRow?.max_seq ?? afterSeq);
    return { events, cursor };
  }

  async events(query: { channel?: string; after?: string; wait?: number; signal?: AbortSignal }): Promise<{ events: VercelBoardWireEvent[]; cursor: string }> {
    const afterSeq = query.after && /^\d+$/.test(query.after) ? Number(query.after) : 0;
    const immediate = this.readEventsSince(query.channel, afterSeq);
    if (immediate.events.length > 0 || !query.wait || query.wait <= 0) {
      return immediate;
    }

    const waitMs = Math.min(300_000, Math.max(10, Math.floor(query.wait * 1000)));
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.shared.waiters.delete(done);
        query.signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      this.shared.waiters.add(done);
      if (query.signal?.aborted) {
        done();
      } else {
        query.signal?.addEventListener("abort", done, { once: true });
      }
    });

    return this.readEventsSince(query.channel, afterSeq);
  }
}
