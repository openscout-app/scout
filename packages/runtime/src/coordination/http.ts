import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  AGENT_ROSTER_MAX_LIMIT, CHAT_SUMMARY_KINDS, CHAT_SUMMARY_MAX_LIMIT, COORDINATION_AUTHORITY, COORDINATION_REACH, COORDINATION_SOURCES, WORK_LENSES,
  type ChatSummaryKind, type CoordinationBase, type CoordinationHead, type CoordinationMapNode, type CoordinationPage, type WorkCounts,
} from "@openscout/protocol";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { workMigrationPhase } from "../sqlite-store.js";
import { writeSsePayload } from "../sse-wire.js";
import { transportPrincipal } from "../transport-principal.js";
import { AgentRosterCursorError, AgentRosterTooLarge, readAgentRoster } from "./agent-roster.js";
import { ChatSummaries, ChatSummaryTooLarge } from "./chat-summary.js";
import { HeadFeed } from "./head-feed.js";
import { installAuxiliaryHeads, readAuxiliaryHead, type AuxiliaryHead } from "./auxiliary-head.js";
import { LiveSet } from "./live-set.js";
import {
  chatSurface, digest, inboxSurface, rowBase, versioned, workSurface,
  type Filters, type Inputs, type Surface,
} from "./projection.js";

const MAX_PAGE = 256 * 1024;
const MAX_CACHE = 32 * 1024 * 1024;
const MAX_ROWS = 16_384;
const TTL = 60_000;
const scopes = ["compartmentId", "missionId", "conversationId", "reach"];
const enums: Record<string, readonly string[]> = {
  reach: COORDINATION_REACH, authority: COORDINATION_AUTHORITY, source: COORDINATION_SOURCES,
  executionMode: ["work", "workload"], lens: WORK_LENSES,
};

type Row = CoordinationBase | CoordinationMapNode;
type Snapshot = Omit<CoordinationPage<Row>, "items" | "next"> & { counts?: WorkCounts; total?: number; partial?: boolean };
type Checkpoint = { head: CoordinationHead; scope: string; fingerprint?: string };
/** One reader's view of one surface at one head. Pages slice it; deeper pages extend it. */
type Stored = { key: string; snapshot: Snapshot; surface: Surface; list: boolean };
const DEFAULT_LIMIT = 40;
type PageToken = { id: string; offset: number; head: string; expires: number };
type Frame = { event: "invalidate" | "origin_reset" | "cursor"; data: object; checkpoint: Checkpoint };
/** An encoded frame and the cursor it leaves its streams at. */
type Sent = { text: string; token: string; checkpoint: Checkpoint };
/**
 * One pass over the open streams. It reads the head once. Streams with equal
 * resume tokens have the same scope, view and cursor, so they share a frame.
 */
type Pulse = { head: () => CoordinationHead; frames: Map<string, Sent | null> };
type Beat = (pulse: Pulse) => void;
const PULSE_MS = 500;
/** A pass that runs longer than this yields to other work, then goes on with a fresh head. */
const PULSE_SLICE_MS = 8;

class ReadError extends Error {
  constructor(readonly status: number, code: string) { super(code); }
}

function query(path: string, params: URLSearchParams) {
  const allowed = path.endsWith("stream") ? [...scopes, "after"] : path === "head" ? scopes
    : [...scopes, "authority", "source", "executionMode", "limit", "before",
      ...(path === "work" ? ["lens", "rootRef", "projectId", "chatRef"] : [])];
  for (const [key, value] of params) {
    if (!allowed.includes(key) || !value.trim() || params.getAll(key).length !== 1 || value.length > 4096
        || (enums[key] && !enums[key].includes(value))
        || (key === "limit" && !/^(?:[1-9]\d?|100)$/.test(value))) throw new ReadError(400, "invalid_filter");
  }
  params.sort();
  return Object.fromEntries(params);
}

/** `chats?view=summary`: `limit`, one `kind`, and `readers`, a JSON array of the reader's own actor ids. */
function summaryQuery(params: URLSearchParams) {
  const { view: _, kind, limit = "100", readers = "[]", ...rest } = Object.fromEntries(params);
  let ids: unknown;
  try { ids = JSON.parse(readers); } catch { /* refused below */ }
  if (Object.keys(rest).length || [...params.keys()].length !== new Set(params.keys()).size
      || (kind !== undefined && !(CHAT_SUMMARY_KINDS as readonly string[]).includes(kind))
      || !/^[1-9]\d{0,3}$/.test(limit) || Number(limit) > CHAT_SUMMARY_MAX_LIMIT
      || !Array.isArray(ids) || ids.length > 16 || !ids.every((id): id is string => typeof id === "string" && id.length <= 512)) {
    throw new ReadError(400, "invalid_filter");
  }
  return { kind: kind as ChatSummaryKind | undefined, limit: Number(limit), readers: ids };
}

/** `agents`: `limit`, and `after`, the `next` of the page before. */
function rosterQuery(params: URLSearchParams) {
  const { after, limit = String(AGENT_ROSTER_MAX_LIMIT), ...rest } = Object.fromEntries(params);
  if (Object.keys(rest).length || [...params.keys()].length !== new Set(params.keys()).size
      || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > AGENT_ROSTER_MAX_LIMIT || (after?.length ?? 0) > 4_096) {
    throw new ReadError(400, "invalid_filter");
  }
  return { limit: Number(limit), cursor: after };
}

function reply(res: RuntimeHttpResponseLike, status: number, body: unknown) {
  replyText(res, status, JSON.stringify(body));
}
function replyText(res: RuntimeHttpResponseLike, status: number, text: string) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(text);
}

/** A bounded invalidation journal and one row count. The original tables still own all records. */
function installJournal({ db }: Inputs) {
  db.exec(`CREATE TABLE IF NOT EXISTS coord_change (
    aux_seq INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, subject_ref TEXT NOT NULL, op TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS coord_trim AFTER INSERT ON coord_change WHEN NEW.aux_seq % 256 = 0 BEGIN
    DELETE FROM coord_change WHERE aux_seq <= NEW.aux_seq - 8192;
  END;`);
  for (const table of ["collaboration_records", "collaboration_events", "delivery_attempts", "bindings"]) {
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS coord_${table}_${op} AFTER ${op} ON ${table} BEGIN
        INSERT INTO coord_change(topic,subject_ref,op) VALUES('${table}',${op === "DELETE" ? "OLD" : "NEW"}.id,'${op}');
      END;`);
    }
  }
  // Work totals read one row. The count is taken again at each start, after
  // the triggers exist, so a rebuilt table cannot leave it wrong.
  const add = (by: string) => `UPDATE coord_work_count SET n = n + ${by} WHERE singleton = 1;`;
  db.exec(`CREATE TABLE IF NOT EXISTS coord_work_count (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), n INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS coord_work_count_insert AFTER INSERT ON collaboration_records WHEN NEW.kind = 'work_item' BEGIN ${add("1")} END;
  CREATE TRIGGER IF NOT EXISTS coord_work_count_delete AFTER DELETE ON collaboration_records WHEN OLD.kind = 'work_item' BEGIN ${add("-1")} END;
  CREATE TRIGGER IF NOT EXISTS coord_work_count_update AFTER UPDATE OF kind ON collaboration_records
    WHEN (OLD.kind = 'work_item') <> (NEW.kind = 'work_item') BEGIN ${add("(NEW.kind = 'work_item') - (OLD.kind = 'work_item')")} END;
  INSERT OR REPLACE INTO coord_work_count SELECT 1, COUNT(*) FROM collaboration_records WHERE kind = 'work_item';`);
}

export class CoordinationReads {
  private readonly epoch = randomUUID();
  private readonly key = randomBytes(32);
  private readonly cache = new Map<string, Stored>();
  private readonly costs = new Map<Surface, number>();
  private volatileSeq = 0;
  private volatileDigest = "";
  private expires = Infinity;
  /** Surface models for the current head only, shared by every reader and page size. */
  private readonly surfaces = new Map<string, Surface>();
  private surfacesAt = "";
  /** The newest stored view per reader, filter and head: repeat reads slice it. */
  private readonly hot = new Map<string, string>();
  /** Open work, live flights and open questions, brought to each head from what changed. */
  private readonly live: LiveSet;
  private readonly summaries: ChatSummaries;
  private readonly heads: HeadFeed;
  private readonly auxiliary: HeadFeed<AuxiliaryHead>;
  private readonly beats = new Set<Beat>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private pulsing = false;

  constructor(private readonly input: Inputs, private readonly now = Date.now) {
    installJournal(input);
    installAuxiliaryHeads(input);
    // Match the previous 15 s reconciliation for silent writes. The server
    // samples only two counters and, after work cutover, the primary head.
    this.auxiliary = new HeadFeed<AuxiliaryHead>(
      changed => input.subscribe?.(changed, "auxiliary") ?? (() => {}),
      () => readAuxiliaryHead(input, this.epoch), now, 15_000,
    );
    this.live = new LiveSet(input);
    this.summaries = new ChatSummaries(input.reader);
    this.heads = new HeadFeed(input.subscribe, (prior) => {
      const seen = this.observe();
      if (prior && prior.auxSeq === seen.auxSeq && prior.mirrorSeq === seen.mirrorSeq
          && prior.volatileSeq === seen.volatileSeq) return prior;
      return this.head(seen);
    }, now);
  }

  private observe() {
    const { mirror, db } = this.input;
    const auxSeq = db.query<{ n: number }>("SELECT COALESCE(MAX(aux_seq),0) AS n FROM coord_change").get()!.n;
    const peers = [...this.input.peers()].sort();
    const volatile = digest([this.input.approvals().map(a => [a.approvalId, a.expiresAt]),
      peers.map(node => [node, mirror.readCursor(node)?.synced])]);
    if (volatile !== this.volatileDigest || this.now() >= this.expires) {
      this.volatileDigest = volatile;
      this.expires = Infinity;
      this.volatileSeq++;
    }
    return { peers, mirrorSeq: mirror.mirrorHead(), auxSeq, volatileSeq: this.volatileSeq };
  }

  private head({ peers, ...seen } = this.observe()): CoordinationHead {
    const { reader } = this.input;
    const { schemaVersion: _, ...spine } = reader.head();
    const viewEpoch = digest([this.epoch, reader.visibilityEpoch(), this.input.operator, peers,
      reader.readInternal(workMigrationPhase) === "spine_authoritative"]);
    return { ...spine, ...seen, viewEpoch };
  }

  private evict(surface: Surface) {
    this.costs.delete(surface);
    for (const [key, cached] of this.surfaces) if (cached === surface) this.surfaces.delete(key);
    for (const [id, entry] of this.cache) if (entry.surface === surface) this.cache.delete(id);
  }

  /** Charge a shared surface once, including growth on continuation and
   * fingerprint reads. Never leave a partially extended model cached. */
  private ensure(surface: Surface, count: number) {
    const { lazy, model } = surface;
    try {
      lazy.ensure(count);
      const bytes = lazy.bytes + model.src.payloadBytes;
      if (bytes > MAX_CACHE || lazy.size > MAX_ROWS) throw new ReadError(413, "narrow_filters");
      this.costs.delete(surface);
      this.costs.set(surface, bytes);
      let total = 0, rows = 0;
      for (const [item, cost] of this.costs) {
        total += cost;
        rows += item.lazy.size;
      }
      for (const [item, cost] of this.costs) {
        if (total <= MAX_CACHE && rows <= MAX_ROWS && this.costs.size <= 64) break;
        total -= cost;
        rows -= item.lazy.size;
        this.evict(item);
      }
      this.expires = Math.min(this.expires, model.expires);
    } catch (error) {
      this.evict(surface);
      throw error;
    }
  }

  /** Build each surface at most once per head. A surface reads only what its first pages need. */
  private surface(path: string, filters: Filters, head: CoordinationHead, limit = DEFAULT_LIMIT): Surface {
    const at = digest(head);
    if (at !== this.surfacesAt) {
      // Old pages cannot extend across a head change. Their signed tokens
      // retain enough information to distinguish drift from expiry.
      this.surfaces.clear();
      this.costs.clear();
      this.cache.clear();
      this.hot.clear();
      this.surfacesAt = at;
    }
    const kind = path === "chats" || path === "inbox" ? path : "work";
    const key = digest([kind, filters]);
    let surface = this.surfaces.get(key);
    if (!surface) {
      const now = this.now();
      const chunk = Math.max(limit + 1, 16);
      if (kind !== "chats") this.live.refresh(head, now);
      surface = kind === "chats" ? chatSurface(this.input, now, filters, chunk)
        : kind === "inbox" ? inboxSurface(this.input, now, filters, this.live)
        : workSurface(this.input, now, filters, chunk, this.live);
      this.surfaces.set(key, surface);
    }
    this.ensure(surface, limit + 1);
    return surface;
  }

  /** A digest of the scoped first pages: an unrelated write leaves it unchanged. */
  private fingerprint(head: CoordinationHead, filters: Filters) {
    const rows = (surface: Surface, limit: number) =>
      surface.lazy.sorted.slice(0, limit).map(row => { const base = versioned(rowBase(row)); return [base.ref, base.version]; });
    const inbox = this.surface("inbox", filters, head);
    const chats = this.surface("chats", filters, head);
    const work = this.surface("work", filters, head);
    return digest([rows(inbox, inbox.lazy.size), inbox.total, rows(chats, DEFAULT_LIMIT), rows(work, DEFAULT_LIMIT), work.counts]);
  }

  private seal(type: string, data: object) {
    const body = Buffer.from(JSON.stringify(data)).toString("base64url");
    const mac = createHmac("sha256", this.key).update(type + body).digest("base64url");
    return [this.epoch, body, mac].join(".");
  }

  private open<T>(type: string, token: string): T {
    const [epoch, body, signature, extra] = token.split(".");
    if (!body || !signature || extra !== undefined || token.length > 4096) throw new ReadError(400, "invalid_cursor");
    if (epoch !== this.epoch) throw new ReadError(type === "page" ? 410 : 409, "view_reset");
    const expected = createHmac("sha256", this.key).update(type + body).digest("base64url");
    if (Buffer.byteLength(signature) !== expected.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
      throw new ReadError(400, "invalid_cursor");
    }
    return JSON.parse(Buffer.from(body, "base64url").toString()) as T;
  }

  private validate(old: CoordinationHead, head: CoordinationHead) {
    if (old.storeId !== head.storeId || old.storeEpoch !== head.storeEpoch || old.viewEpoch !== head.viewEpoch
        || old.nodeId !== head.nodeId) throw new ReadError(409, "view_reset");
    if (old.seq > head.seq || old.mirrorSeq > head.mirrorSeq || old.auxSeq > head.auxSeq
        || old.volatileSeq > head.volatileSeq) throw new ReadError(409, "cursor_ahead");
    if (old.seq < head.minSeq) throw new ReadError(410, "cursor_compacted");
    if (old.auxSeq < head.auxSeq) {
      const retained = this.input.db.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM coord_change WHERE aux_seq > ? AND aux_seq <= ?").get(old.auxSeq, head.auxSeq)!.n;
      if (retained !== head.auxSeq - old.auxSeq) throw new ReadError(410, "aux_gap");
    }
    if (old.mirrorSeq < head.mirrorSeq) {
      const window = this.input.mirror.coordinationWindow(old.mirrorSeq, head.mirrorSeq);
      if (window.count !== head.mirrorSeq - old.mirrorSeq) throw new ReadError(410, "mirror_gap");
      return window;
    }
  }

  /** The page's JSON. Sizing it takes the whole text, so that text is also the response. */
  private page(path: string, params: Record<string, string>, principal: string, checkpoint: Checkpoint): string {
    const { before, limit, ...filters } = params;
    const key = digest([principal, path, filters]);
    const now = this.now();
    for (const [id, entry] of this.cache) {
      if (entry.snapshot.asOf + TTL > now) break;
      this.cache.delete(id);
    }
    let entry: Stored | undefined, offset = 0, id: string;
    if (before) {
      const token = this.open<PageToken>("page", before);
      if (token.expires <= now) throw new ReadError(410, "page_expired");
      if (token.head !== digest(checkpoint.head)) throw new ReadError(409, "head_drift");
      ({ id, offset } = token);
      entry = this.cache.get(id);
      if (!entry) throw new ReadError(410, "page_expired");
      if (key !== entry.key) throw new ReadError(409, "scope_mismatch");
    } else {
      const { head } = checkpoint;
      const hot = digest([key, head, checkpoint.fingerprint ?? null]);
      id = this.hot.get(hot) ?? "";
      entry = this.cache.get(id);
      if (!entry) {
        // Never reuse an expired ID: its old page tokens must keep failing.
        id = randomUUID();
        entry = this.store(path, filters, key, checkpoint, Number(limit ?? DEFAULT_LIMIT), now);
        if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(id, entry);
        if (this.hot.size >= 256) this.hot.clear();
        this.hot.set(hot, id);
      }
    }
    const { snapshot, surface, list } = entry;
    const { lazy } = surface;
    let end = offset + Number(limit ?? DEFAULT_LIMIT);
    this.ensure(surface, end + 1);
    end = Math.min(end, lazy.sorted.length);
    for (;;) {
      const next = end < lazy.sorted.length ? this.seal("page", {
        id, offset: end, head: digest(snapshot.head), expires: snapshot.asOf + TTL,
      } satisfies PageToken) : null;
      const slice = lazy.sorted.slice(offset, end);
      const visible = new Set(slice.map(r => rowBase(r).ref));
      const items = slice.map(r => {
        versioned(rowBase(r));
        if (!("item" in r)) return r;
        return list ? r.item : { ...r, edges: r.edges.map(e => ({ ...e, boundary: !visible.has(e.target) })) };
      });
      const text = JSON.stringify({ ...snapshot, items, next });
      if (Buffer.byteLength(text) <= MAX_PAGE) return text;
      if (end <= offset + 1) throw new ReadError(413, "item_too_large");
      end = offset + Math.floor((end - offset) / 2);
    }
  }

  /** The first read of a view: its surface at this head, its sources and its counts. */
  private store(path: string, filters: Record<string, string>, key: string, checkpoint: Checkpoint, limit: number, now: number): Stored {
    const { head } = checkpoint;
    const surface = this.surface(path, filters, head, limit);
    const { lazy, model } = surface;
    const unsupported = filters.source && filters.source !== "scout" && !(path === "inbox" && filters.source === "a2a");
    const partial = model.partial || Boolean(unsupported);
    const sources: Snapshot["sources"] = [
      { source: "scout", instance: head.nodeId, state: model.partial ? "partial" : "current", observedAt: now },
    ];
    const origins = new Map<string, boolean>();
    for (const entry of lazy.sorted.slice(0, lazy.safe)) {
      const row = rowBase(entry);
      if (row.authorityNodeId && row.authorityNodeId !== head.nodeId) origins.set(row.authorityNodeId, row.stale);
    }
    for (const [instance, stale] of origins) {
      sources.push({ source: "scout", instance, state: stale ? "stale" : "current", observedAt: now });
    }
    if (path === "inbox" && lazy.sorted.some(d => rowBase(d).source === "a2a")) {
      sources.push({ source: "a2a", instance: head.nodeId, state: "current", observedAt: now });
    }
    if (unsupported) sources.push({ source: filters.source as CoordinationBase["source"],
      instance: head.nodeId, state: "partial", observedAt: null, reason: "source_not_projected" });
    const snapshot: Snapshot = { schema: "scout.coordination/v1", head, resume: this.seal("resume", checkpoint), asOf: now, sources,
      ...(path === "inbox" ? { total: surface.total } : {}), ...(path === "work" ? { counts: surface.counts, partial } : {}) };
    const list = path !== "chats" && path !== "inbox" && (filters.lens ?? "list") === "list";
    return { key, snapshot, surface, list };
  }

  handle(req: RuntimeHttpRequestLike, res: RuntimeHttpResponseLike, url: URL, restricted = () => false) {
    const ctx = req.transportContext;
    const principal = transportPrincipal(ctx);
    if (!ctx || ctx.transport === "remote" || ctx.peer || ctx.scoped || ctx.guest || !principal
        || !["local_operator", "local_process"].includes(principal.kind)
        || req.headers.origin !== undefined || req.headers["x-openscout-forwarded-node-id"] !== undefined) {
      return reply(res, 403, { error: "local_only" });
    }
    try {
      const path = url.pathname.slice("/v1/coordination/".length);
      if (path === "chats" && url.searchParams.get("view") === "summary") {
        return reply(res, 200, this.summaries.page({ now: this.now(), ...summaryQuery(url.searchParams) }));
      }
      if (path === "agents") {
        return reply(res, 200, readAgentRoster(this.input.reader, { now: this.now(), ...rosterQuery(url.searchParams) }));
      }
      // Local, whole-head observations are complete replacements. Filtered
      // subscribers use the resumable changes stream and its scoped cursors.
      const live = url.searchParams.get("live");
      if (path === "head" && (live === "1" || live === "auxiliary")) {
        if (url.searchParams.size !== 1) throw new ReadError(400, "invalid_filter");
        if (restricted()) throw new ReadError(403, "access_revoked");
        return (live === "auxiliary" ? this.auxiliary : this.heads).open(res, restricted);
      }
      const params = query(path, url.searchParams);
      const scopeFilters = Object.fromEntries(Object.entries(params).filter(([k]) => scopes.includes(k)));
      const scope = digest([principal, scopeFilters]);
      const head = this.head();
      const checkpoint = (current: CoordinationHead): Checkpoint => ({
        head: current, scope,
        // A digest of the scoped, joined view catches removals and old memberships too.
        fingerprint: Object.keys(scopeFilters).length ? this.fingerprint(current, scopeFilters) : undefined,
      });
      if (path.endsWith("stream")) {
        const token = String(req.headers["last-event-id"] ?? "").trim() || params.after;
        const start = token ? this.open<Checkpoint>("resume", token) : undefined;
        if (start && start.scope !== scope) throw new ReadError(409, "scope_mismatch");
        if (start) this.validate(start.head, head);
        return this.stream(res, start && { token: token!, checkpoint: start }, checkpoint, restricted);
      }
      const point = params.before ? { head, scope } : checkpoint(head);
      if (path === "head") reply(res, 200, { head, resume: this.seal("resume", point) });
      else replyText(res, 200, this.page(path, params, digest(principal), point));
    } catch (error) {
      if (error instanceof AgentRosterCursorError) return reply(res, 400, { error: "invalid_cursor" });
      if (error instanceof ChatSummaryTooLarge || error instanceof AgentRosterTooLarge) return reply(res, 413, { error: "narrow_filters" });
      if (error instanceof ReadError) return reply(res, error.status, { error: error.message, detail: "Reload from coordination head." });
      return reply(res, 503, { error: "coordination_unavailable" });
    }
  }

  private advance(previous: Checkpoint, head: CoordinationHead, checkpoint: (head: CoordinationHead) => Checkpoint): Frame | undefined {
    const old = previous.head;
    const window = this.validate(old, head);
    // Drain resets independently. Do not consume unrelated changes in this ID.
    if (window?.reset) {
      // Do not expose an unrelated origin to a filtered subscriber. The
      // baseline already represents this exact authorized view.
      if (previous.fingerprint) {
        const current = checkpoint(head);
        if (current.fingerprint === previous.fingerprint) {
          return { event: "cursor", data: { head }, checkpoint: current };
        }
      }
      // Earlier puts/deletes may belong to *other* origins. Dirty all views
      // before reporting the reset rather than skipping that prefix.
      if (window.reset > old.mirrorSeq + 1) {
        const prefix = { ...old, mirrorSeq: window.reset - 1 };
        return { event: "invalidate", data: { topics: ["inbox","chats","work"], refs: [], head: prefix },
          checkpoint: { ...previous, head: prefix } };
      }
      const drained = { ...old, mirrorSeq: window.reset };
      return { event: "origin_reset", data: { originNodeId: window.origin, reloadOrigin: true, head: drained },
        checkpoint: { ...previous, head: drained } };
    }
    if (old.seq === head.seq && old.auxSeq === head.auxSeq && old.mirrorSeq === head.mirrorSeq
        && old.volatileSeq === head.volatileSeq) return;
    const next = checkpoint(head);
    if (previous.fingerprint && previous.fingerprint === next.fingerprint) {
      return { event: "cursor", data: { head }, checkpoint: next };
    }
    return { event: "invalidate", data: { topics: ["inbox","chats","work"], refs: [], head }, checkpoint: next };
  }

  /** Serve these streams from as few head reads as possible, yielding between them when the pass runs long. */
  private pulse(beats: Beat[]) {
    const yieldAt = performance.now() + PULSE_SLICE_MS;
    let head: CoordinationHead | undefined;
    const pulse: Pulse = { head: () => head ??= this.head(), frames: new Map() };
    while (beats.length) {
      beats.shift()!(pulse);
      if (beats.length && performance.now() >= yieldAt) return void setImmediate(() => this.pulse(beats));
    }
    this.pulsing = false;
  }

  private stream(res: RuntimeHttpResponseLike, start: { token: string; checkpoint: Checkpoint } | undefined, checkpoint: (h: CoordinationHead) => Checkpoint, restricted: () => boolean) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    const reset = (reason: string) => res.end("event: reset\ndata: " + JSON.stringify({ reason }) + "\n\n");
    if (!start) return reset("bootstrap");
    let cursor = start;
    let heartbeat = this.now() + 15_000;
    const stop = () => {
      this.beats.delete(beat);
      if (this.beats.size) return;
      clearInterval(this.timer);
      this.timer = undefined;
    };
    const beat: Beat = pulse => {
      if (!this.beats.has(beat)) return;
      if (res.destroyed || res.writableEnded) return stop();
      try {
        if (restricted()) throw new ReadError(403, "access_revoked");
        let sent = pulse.frames.get(cursor.token);
        if (sent === undefined) {
          const frame = this.advance(cursor.checkpoint, pulse.head(), checkpoint);
          const token = frame && this.seal("resume", frame.checkpoint);
          sent = frame && token ? { token, checkpoint: frame.checkpoint,
            text: `id: ${token}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n` } : null;
          pulse.frames.set(cursor.token, sent);
        }
        if (!sent && this.now() < heartbeat) return;
        if (!writeSsePayload(res, sent?.text ?? ": heartbeat\n\n")) return stop();
        if (sent) cursor = sent;
        heartbeat = this.now() + 15_000;
      } catch (error) {
        stop();
        // One broken response must not end the pass for the others.
        try { reset(error instanceof ReadError ? error.message : "unavailable"); } catch { res.destroy?.(); }
      }
    };
    this.beats.add(beat);
    this.timer ??= setInterval(() => {
      if (this.pulsing) return;
      this.pulsing = true;
      this.pulse([...this.beats]);
    }, PULSE_MS);
    res.on("close", stop);
    res.on("error", stop);
    res.write(": connected\n\n");
    beat({ head: () => this.head(), frames: new Map() });
  }
}
