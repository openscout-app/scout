import type { VercelBoardConnectionConfig, VercelBoardMirrorState } from "@openscout/protocol";
import { VercelBoardHttpError, type VercelBoardTransport } from "./client.js";
import { VercelBoardMirror, vercelBoardDerivedHandoffs, vercelBoardHandoffOf, vercelBoardOriginOf, type VercelBoardTaskEventRow } from "./mirror.js";
import type { VercelBoardStore } from "./store.js";
import type { VercelBoardWireMessage } from "./wire.js";

export interface VercelBoardFollowerDeps {
  connection: Pick<VercelBoardConnectionConfig, "id" | "principal" | "profile">;
  transport: VercelBoardTransport;
  store: VercelBoardStore;
  mirror: VercelBoardMirror;
  /** Resolve routing preferences before publishing a live batch. */
  beforeDelta?(controlChanged: boolean): Promise<void>;
  /**
   * Side effects for changed task roots, before the read commits: custody
   * checks and promoted work items. Must be idempotent, since a lost commit
   * replays the read.
   */
  apply(roots: VercelBoardWireMessage[]): Promise<void>;
  /** Messages the board deleted or no longer has, before the read commits. Idempotent. */
  missing?(ids: string[]): Promise<void>;
  /** After the commit: the hand-offs the read recorded for the first time. */
  published?(rows: VercelBoardTaskEventRow[]): void;
  /** After the commit: the task roots the copy now holds at a newer version. The dispatcher wakes on a ready one. */
  committed?(channel: string, roots: VercelBoardWireMessage[]): void;
  /** After the commit on an incremental live delta (`delta === true`): newly committed non-deleted messages (both roots and replies). Never fires on backfill or re-read. */
  messagesCommitted?(channel: string, messages: VercelBoardWireMessage[]): void;
  /** A channel enters a backfill or a re-read, or ends one. */
  phase?(channel: string, state: VercelBoardMirrorState): void;
  now?: () => number;
}

/**
 * The board behind a connection is not the one Scout copied: its feed went
 * back, or a message Scout holds is a different message there. The copy is
 * of another board and must be dropped, not merged.
 */
export class VercelBoardBoardChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VercelBoardBoardChangedError";
  }
}

/** A numeric feed cursor that went back: a board's feed only moves forward, so this is another board. */
export function vercelBoardCursorWentBack(stored: string, answered: string): boolean {
  if (!/^\d{1,30}$/.test(stored) || !/^\d{1,30}$/.test(answered)) return false;
  return BigInt(answered) < BigInt(stored);
}

/** Cursor channel key for board-wide polling (`followMode: "board"`). */
export const VERCEL_BOARD_BOARD_CURSOR_CHANNEL = "*";

/** The newest messages a backfill reads: one bulk call. Older threads come in through the task list. */
const BACKFILL_MESSAGES = 500;
const TASK_LIST_PAGES = 50;
/** Board keeps 30 days of events. A cursor near that age is read again rather than trusted. */
const FEED_RETENTION_MS = 29 * 24 * 60 * 60_000;

interface Read {
  messages: Map<string, VercelBoardWireMessage>;
  deleted: Map<string, string>;
  events: VercelBoardTaskEventRow[];
}

/**
 * Keeps a mirrored channel's copy. A narrowed caller reads each channel's own
 * feed: one cursor per channel. Each event carries its message as it is after
 * the event, so the copy applies it without a read; versions drop repeats.
 */
export class VercelBoardFollower {
  private readonly now: () => number;

  constructor(private readonly deps: VercelBoardFollowerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Check that the board still holds the messages Scout copied. A board
   * served again from an empty directory, on the same URL, numbers its
   * messages from the start: the same ID names another message. Reads the
   * newest few copied messages; a message created at another time throws.
   */
  async verifyBoard(channels: readonly string[]): Promise<void> {
    const { connection, transport, mirror } = this.deps;
    const sample = channels.flatMap(channel => mirror.window(connection.id, channel, 2))
      .filter(message => !message.deleted && typeof message.createdAt === "number")
      .slice(-3);
    for (const known of sample) {
      const current = await transport.message(known.id);
      const createdAt = current?.createdAt ? Date.parse(current.createdAt) : NaN;
      if (current && Number.isFinite(createdAt) && createdAt !== known.createdAt) {
        throw new VercelBoardBoardChangedError(`message ${known.id} on the board was created at ${current.createdAt}, but the one Scout copied was created at ${new Date(known.createdAt!).toISOString()}`);
      }
    }
  }

  /** One read of the feed. Returns the number of messages it changed. */
  async step(channel: string, options: { wait?: number; signal?: AbortSignal } = {}): Promise<number> {
    const { connection, store, transport } = this.deps;
    const stored = store.cursor(connection.id, channel);
    if (!stored) return this.backfill(channel, "backfilling");
    if (this.now() - stored.updatedAt > FEED_RETENTION_MS) return this.backfill(channel, "re_reading");
    let answer;
    try {
      answer = await transport.events({ channel, after: stored.cursor, wait: options.wait, signal: options.signal });
    } catch (error) {
      // The feed no longer has our cursor. Read the channel again; do not replay.
      if (error instanceof VercelBoardHttpError && error.code === "invalid_cursor") {
        await this.verifyBoard([channel]);
        return this.backfill(channel, "re_reading");
      }
      throw error;
    }
    if (vercelBoardCursorWentBack(stored.cursor, answer.cursor)) {
      throw new VercelBoardBoardChangedError(`the board's feed went back from cursor ${stored.cursor} to ${answer.cursor}`);
    }
    const read: Read = { messages: new Map(), deleted: new Map(), events: [] };
    const fetch = new Set<string>();
    for (const event of answer.events) {
      if (event.message) keepNewest(read.messages, event.message);
      else if (event.type === "message.deleted") {
        const id = idOf(event.payload);
        if (id) read.deleted.set(id, channel);
      } else if (event.type.startsWith("task.") || event.type.startsWith("message.")) {
        const id = idOf(event.payload);
        if (id) fetch.add(id);
      }
      const handoff = vercelBoardHandoffOf(connection.id, channel, event, this.now());
      if (handoff) read.events.push(handoff);
    }
    for (const id of fetch) {
      if (read.messages.has(id) || read.deleted.has(id)) continue;
      const message = await transport.message(id);
      if (message?.id === id) keepNewest(read.messages, message);
    }
    return this.commit(channel, stored.cursor, answer.cursor, read, answer.events.length > 0);
  }

  /**
   * One read of the board-wide feed (`GET /events?after=...&wait=...` with no
   * `channel` filter), used when `followMode` is `"board"`.
   */
  async stepBoard(channels: readonly string[], options: { wait?: number; signal?: AbortSignal } = {}): Promise<number> {
    const { connection, store, transport } = this.deps;
    const stored = store.cursor(connection.id, VERCEL_BOARD_BOARD_CURSOR_CHANNEL);
    if (!stored) return this.backfillBoard(channels, "backfilling");
    if (this.now() - stored.updatedAt > FEED_RETENTION_MS) return this.backfillBoard(channels, "re_reading");
    let answer;
    try {
      answer = await transport.events({ after: stored.cursor, wait: options.wait, signal: options.signal });
    } catch (error) {
      if (error instanceof VercelBoardHttpError && error.code === "invalid_cursor") {
        await this.verifyBoard(channels);
        return this.backfillBoard(channels, "re_reading");
      }
      throw error;
    }
    if (vercelBoardCursorWentBack(stored.cursor, answer.cursor)) {
      throw new VercelBoardBoardChangedError(`the board's feed went back from cursor ${stored.cursor} to ${answer.cursor}`);
    }
    const read: Read = { messages: new Map(), deleted: new Map(), events: [] };
    const fetch = new Set<string>();
    for (const event of answer.events) {
      const eventChannel = event.message?.channel
        ?? (typeof event.payload.channel === "string" && event.payload.channel ? event.payload.channel : VERCEL_BOARD_BOARD_CURSOR_CHANNEL);
      if (event.message) keepNewest(read.messages, event.message);
      else if (event.type === "message.deleted") {
        const id = idOf(event.payload);
        if (id) read.deleted.set(id, eventChannel);
      } else if (event.type.startsWith("task.") || event.type.startsWith("message.")) {
        const id = idOf(event.payload);
        if (id) fetch.add(id);
      }
      const handoff = vercelBoardHandoffOf(connection.id, eventChannel, event, this.now());
      if (handoff) read.events.push(handoff);
    }
    for (const id of fetch) {
      if (read.messages.has(id) || read.deleted.has(id)) continue;
      const message = await transport.message(id);
      if (message?.id === id) keepNewest(read.messages, message);
    }
    return this.commit(VERCEL_BOARD_BOARD_CURSOR_CHANNEL, stored.cursor, answer.cursor, read, answer.events.length > 0);
  }

  /** Bulk backfill across channels before starting board-wide polling. Never fires `messagesCommitted`. */
  async backfillBoard(channels: readonly string[], state: "backfilling" | "re_reading" = "backfilling"): Promise<number> {
    const { connection, store, transport, mirror } = this.deps;
    this.deps.phase?.(VERCEL_BOARD_BOARD_CURSOR_CHANNEL, state);
    for (const channel of channels) this.deps.phase?.(channel, state);
    try {
      const from = store.cursor(connection.id, VERCEL_BOARD_BOARD_CURSOR_CHANNEL)?.cursor ?? null;
      const head = await transport.events({ wait: 0 });
      const read: Read = { messages: new Map(), deleted: new Map(), events: [] };
      for (const channel of channels) {
        const page = await transport.channelMessages({ channel, limit: BACKFILL_MESSAGES });
        for (const message of page.messages) keepNewest(read.messages, message);
        let after: string | undefined;
        for (let pageIndex = 0; pageIndex < TASK_LIST_PAGES; pageIndex++) {
          const list = await transport.tasks({ channel, after });
          for (const message of list.tasks) keepNewest(read.messages, message);
          if (!list.cursor || !list.tasks.length || list.cursor === after) break;
          after = list.cursor;
        }
        for (const id of mirror.openTasks(connection.id, channel)) {
          if (read.messages.has(id)) continue;
          const message = await transport.message(id);
          if (message?.id === id) keepNewest(read.messages, message);
          else if (!message) read.deleted.set(id, channel);
        }
      }
      const roots = [...read.messages.values()].filter(message => message.task && message.re === null);
      const known = mirror.tasksWithEvents(connection.id, roots.map(root => root.id));
      for (const root of roots) if (!known.has(root.id)) read.events.push(...vercelBoardDerivedHandoffs(connection.id, root, this.now()));
      return await this.commit(VERCEL_BOARD_BOARD_CURSOR_CHANNEL, from, head.cursor, read, false);
    } finally {
      this.deps.phase?.(VERCEL_BOARD_BOARD_CURSOR_CHANNEL, "mirrored");
      for (const channel of channels) this.deps.phase?.(channel, "mirrored");
    }
  }

  /**
   * Read the channel in bulk: take the feed's head first, then the newest
   * messages in one call and the task list, then each open task the copy
   * holds that both omitted. Following starts at that head, so nothing after
   * it is missed; versions drop what the head's events repeat.
   */
  async backfill(channel: string, state: "backfilling" | "re_reading" = "backfilling"): Promise<number> {
    const { connection, store, transport, mirror } = this.deps;
    this.deps.phase?.(channel, state);
    try {
      const from = store.cursor(connection.id, channel)?.cursor ?? null;
      const head = await transport.events({ channel, wait: 0 });
      const read: Read = { messages: new Map(), deleted: new Map(), events: [] };
      const page = await transport.channelMessages({ channel, limit: BACKFILL_MESSAGES });
      for (const message of page.messages) keepNewest(read.messages, message);
      let after: string | undefined;
      for (let pageIndex = 0; pageIndex < TASK_LIST_PAGES; pageIndex++) {
        const list = await transport.tasks({ channel, after });
        for (const message of list.tasks) keepNewest(read.messages, message);
        if (!list.cursor || !list.tasks.length || list.cursor === after) break;
        after = list.cursor;
      }
      for (const id of mirror.openTasks(connection.id, channel)) {
        if (read.messages.has(id)) continue;
        const message = await transport.message(id);
        if (message?.id === id) keepNewest(read.messages, message);
        else if (!message) read.deleted.set(id, channel);
      }
      const roots = [...read.messages.values()].filter(message => message.task && message.re === null);
      const known = mirror.tasksWithEvents(connection.id, roots.map(root => root.id));
      for (const root of roots) if (!known.has(root.id)) read.events.push(...vercelBoardDerivedHandoffs(connection.id, root, this.now()));
      return await this.commit(channel, from, head.cursor, read, false);
    } finally {
      this.deps.phase?.(channel, "mirrored");
    }
  }

  /**
   * The periodic check: re-list the channel's tasks and take any newer
   * version. It does not move the cursor, so the feed stays the record of
   * what happened in between.
   */
  async refresh(channel: string): Promise<number> {
    const { connection, transport, mirror } = this.deps;
    const roots = new Map<string, VercelBoardWireMessage>();
    let after: string | undefined;
    for (let pageIndex = 0; pageIndex < TASK_LIST_PAGES; pageIndex++) {
      const list = await transport.tasks({ channel, after });
      for (const message of list.tasks) keepNewest(roots, message);
      if (!list.cursor || !list.tasks.length || list.cursor === after) break;
      after = list.cursor;
    }
    const newer = [...roots.values()].filter(root => root.version > (mirror.version(connection.id, root.id) ?? -1));
    if (!newer.length) return 0;
    await this.deps.apply(newer.filter(root => root.task));
    const changed = newer.filter(root => mirror.upsert(connection.id, root, vercelBoardOriginOf(root, connection)));
    const changedRoots = changed.filter(root => root.task && root.re === null);
    if (changedRoots.length) this.deps.committed?.(channel, changedRoots);
    return changed.length;
  }

  private async commit(cursorChannel: string, from: string | null, to: string, read: Read, delta: boolean): Promise<number> {
    const { connection, store, mirror } = this.deps;
    if (delta) {
      const controlChanged = cursorChannel === "scout/control"
        || [...read.messages.values()].some(message => message.channel === "scout/control")
        || [...read.deleted.entries()].some(([id, channel]) =>
          channel === "scout/control"
          || channel === VERCEL_BOARD_BOARD_CURSOR_CHANNEL
          || mirror.message(connection.id, id)?.channel === "scout/control",
        );
      await this.deps.beforeDelta?.(controlChanged);
    }
    const newer = [...read.messages.values()].filter(message => message.version > (mirror.version(connection.id, message.id) ?? -1));
    const roots = newer.filter(message => message.task && message.re === null);
    if (roots.length) await this.deps.apply(roots);
    if (read.deleted.size) await this.deps.missing?.([...read.deleted.keys()]);
    const { changed, recorded, committedMessages } = store.commit({
      connectionId: connection.id, channel: cursorChannel, from, to, delta,
      apply: () => {
        let changed = 0;
        const committedMessages: VercelBoardWireMessage[] = [];
        for (const message of newer) {
          if (mirror.upsert(connection.id, message, vercelBoardOriginOf(message, connection))) {
            changed++;
            if (!message.deleted) committedMessages.push(message);
          }
        }
        for (const [id, deletedChannel] of read.deleted) {
          if (mirror.tombstone(connection.id, id, deletedChannel)) changed++;
        }
        const recorded = mirror.recordEvents(read.events);
        // A pass can see the old totals after a plan was extended, before this read.
        if (recorded.length) store.reopenPlansWithUnreadEvents(connection.id, recorded.map(event => event.taskId));
        return { changed, recorded, committedMessages };
      },
    });
    if (recorded.length) this.deps.published?.(recorded);
    if (roots.length) {
      if (cursorChannel === VERCEL_BOARD_BOARD_CURSOR_CHANNEL) {
        for (const [ch, list] of groupByChannel(roots)) this.deps.committed?.(ch, list);
      } else {
        this.deps.committed?.(cursorChannel, roots);
      }
    }
    if (delta && committedMessages.length) {
      if (cursorChannel === VERCEL_BOARD_BOARD_CURSOR_CHANNEL) {
        for (const [ch, list] of groupByChannel(committedMessages)) this.deps.messagesCommitted?.(ch, list);
      } else {
        this.deps.messagesCommitted?.(cursorChannel, committedMessages);
      }
    }
    return changed;
  }
}

function groupByChannel(messages: readonly VercelBoardWireMessage[]): Map<string, VercelBoardWireMessage[]> {
  const byChannel = new Map<string, VercelBoardWireMessage[]>();
  for (const message of messages) {
    const list = byChannel.get(message.channel);
    if (list) list.push(message);
    else byChannel.set(message.channel, [message]);
  }
  return byChannel;
}

function idOf(payload: Record<string, unknown>): string | undefined {
  const id = payload.id;
  return typeof id === "string" && id ? id : typeof id === "number" ? String(id) : undefined;
}

function keepNewest(messages: Map<string, VercelBoardWireMessage>, message: VercelBoardWireMessage): void {
  const current = messages.get(message.id);
  if (!current || message.version >= current.version) messages.set(message.id, message);
}
