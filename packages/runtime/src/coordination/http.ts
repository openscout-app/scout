import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  COORDINATION_AUTHORITY, COORDINATION_REACH, COORDINATION_SOURCES, WORK_LENSES,
  type CoordinationBase, type CoordinationHead, type CoordinationMapNode, type CoordinationPage, type WorkCounts,
} from "@openscout/protocol";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { transportPrincipal } from "../transport-principal.js";
import { digest, project, type Inputs, type Projection } from "./projection.js";

const MAX_PAGE = 256 * 1024;
const MAX_CACHE = 32 * 1024 * 1024;
const TTL = 60_000;
const scopes = ["compartmentId", "missionId", "conversationId", "reach"];
const enums: Record<string, readonly string[]> = {
  reach: COORDINATION_REACH, authority: COORDINATION_AUTHORITY, source: COORDINATION_SOURCES,
  executionMode: ["work", "workload"], lens: WORK_LENSES,
};

type Row = CoordinationBase | CoordinationMapNode;
type Snapshot = CoordinationPage<Row> & { counts?: WorkCounts; total?: number; partial?: boolean };
type Checkpoint = { head: CoordinationHead; scope: string; fingerprint?: string };
type Stored = { key: string; snapshot: Snapshot; bytes: number };
type Frame = { event: "invalidate" | "origin_reset" | "cursor"; data: object; checkpoint: Checkpoint };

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

function select(view: Projection, filters: Record<string, string>) {
  const matches = (row: CoordinationBase) => {
    const context = view.scopes.get(row.ref);
    return Object.entries(filters).every(([key, value]) => {
      switch (key) {
        case "reach": case "authority": case "source": case "executionMode": return row[key] === value;
        case "compartmentId": case "missionId": case "conversationId": case "projectId": case "chatRef":
          return context?.[key] === value;
        case "rootRef": return row.ref === value || context?.rootRef === value || ("workRef" in row && row.workRef === value);
        default: return true;
      }
    });
  };
  return { nodes: view.nodes.filter(n => matches(n.item)), flights: view.flights.filter(matches),
    inbox: view.inbox.filter(matches), chats: view.chats.filter(matches) };
}

function base(row: Row) { return "item" in row ? row.item : row; }
function ordered(a: Row, b: Row) {
  const x = base(a), y = base(b);
  return y.updatedAt - x.updatedAt || (x.ref < y.ref ? 1 : x.ref > y.ref ? -1 : 0);
}

function reply(res: RuntimeHttpResponseLike, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/** A bounded invalidation journal only. The original tables still own all records. */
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
}

export class CoordinationReads {
  private readonly epoch = randomUUID();
  private readonly key = randomBytes(32);
  private readonly cache = new Map<string, Stored>();
  private bytes = 0;
  private volatileSeq = 0;
  private volatileDigest = "";
  private expires = Infinity;
  private memo?: { key: string; view: Projection };

  constructor(private readonly input: Inputs, private readonly now = Date.now) {
    installJournal(input);
  }

  private head(): CoordinationHead {
    const { reader, mirror, db } = this.input;
    const { schemaVersion: _, ...spine } = reader.head();
    const auxSeq = db.query<{ n: number }>("SELECT COALESCE(MAX(aux_seq),0) AS n FROM coord_change").get()!.n;
    const peers = [...this.input.peers()].sort();
    const volatile = digest([this.input.approvals().map(a => [a.approvalId, a.expiresAt]),
      peers.map(node => mirror.readCursor(node)?.synced)]);
    if (volatile !== this.volatileDigest || this.now() >= this.expires) {
      this.volatileDigest = volatile;
      this.expires = Infinity;
      this.volatileSeq++;
    }
    const viewEpoch = digest([this.epoch, reader.visibilityEpoch(), this.input.operator, peers]);
    return { ...spine, mirrorSeq: mirror.mirrorHead(), auxSeq, viewEpoch, volatileSeq: this.volatileSeq };
  }

  private projection(head: CoordinationHead) {
    const key = digest(head);
    if (this.memo?.key === key) return this.memo.view;
    const view = project(this.input, this.now());
    this.expires = view.expires;
    // A single shared read model per head. Never retain unbounded history between requests.
    const size = view.nodes.length + view.chats.length + view.flights.length + view.inbox.length;
    this.memo = size <= 10_000 ? { key, view } : undefined;
    return view;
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

  private page(path: string, params: Record<string, string>, principal: string, checkpoint: Checkpoint) {
    const { before, limit, ...filters } = params;
    const key = digest([principal, path, filters]);
    const now = this.now();
    const prune = (required: number) => {
      for (const [id, entry] of this.cache) {
        if (entry.snapshot.asOf + TTL > now && this.bytes + required <= MAX_CACHE && this.cache.size + Number(required > 0) <= 128) break;
        this.bytes -= entry.bytes;
        this.cache.delete(id);
      }
    };
    prune(0);
    let snapshot: Snapshot, offset = 0, id: string = randomUUID();
    if (before) {
      ({ id, offset } = this.open<{ id: string; offset: number }>("page", before));
      const entry = this.cache.get(id);
      if (!entry) throw new ReadError(410, "page_expired");
      if (key !== entry.key) throw new ReadError(409, "scope_mismatch");
      snapshot = entry.snapshot;
      const window = this.validate(snapshot.head, checkpoint.head);
      if (window?.reset) throw new ReadError(410, "origin_reset");
    } else {
      const { head } = checkpoint;
      const view = this.projection(head);
      const { chats, nodes, flights, inbox } = select(view, filters);
      const counts: WorkCounts = { yours: 0, working: 0, blocked: 0, done: 0 };
      for (const { item } of nodes) counts[item.group]++;
      const items: Row[] = path === "chats" ? chats : path === "inbox" ? inbox
        : filters.lens === "map" ? nodes : filters.lens === "flights" ? flights : nodes.map(n => n.item);
      const unsupported = filters.source && filters.source !== "scout" && !(path === "inbox" && filters.source === "a2a");
      const partial = view.partial || Boolean(unsupported);
      const sources: Snapshot["sources"] = [
        { source: "scout", instance: head.nodeId, state: view.partial ? "partial" : "current", observedAt: now },
      ];
      const origins = new Map<string, boolean>();
      for (const entry of items) {
        const row = base(entry);
        if (row.authorityNodeId && row.authorityNodeId !== head.nodeId) origins.set(row.authorityNodeId, row.stale);
      }
      for (const [instance, stale] of origins) {
        sources.push({ source: "scout", instance, state: stale ? "stale" : "current", observedAt: now });
      }
      if (path === "inbox" && inbox.some(d => d.source === "a2a")) {
        sources.push({ source: "a2a", instance: head.nodeId, state: "current", observedAt: now });
      }
      if (unsupported) sources.push({ source: filters.source as CoordinationBase["source"],
        instance: head.nodeId, state: "partial", observedAt: null, reason: "source_not_projected" });
      snapshot = { schema: "scout.coordination/v1", head, resume: this.seal("resume", checkpoint),
        items: items.sort(ordered), next: null, asOf: now,
        sources,
        ...(path === "inbox" ? { total: inbox.length } : {}), ...(path === "work" ? { counts, partial } : {}) };
    }
    let end = Math.min(offset + Number(limit ?? 40), snapshot.items.length);
    for (;;) {
      const next = end < snapshot.items.length ? this.seal("page", { id, offset: end }) : null;
      const slice = snapshot.items.slice(offset, end);
      const visible = new Set(slice.map(r => base(r).ref));
      const items = slice.map(r => "item" in r ? { ...r, edges: r.edges.map(e => ({ ...e, boundary: !visible.has(e.target) })) } : r);
      const result = { ...snapshot, items, next };
      if (Buffer.byteLength(JSON.stringify(result)) <= MAX_PAGE) {
        if (!before && next) {
          const bytes = Buffer.byteLength(JSON.stringify(snapshot));
          if (bytes > MAX_CACHE) throw new ReadError(413, "narrow_filters");
          prune(bytes);
          this.cache.set(id, { snapshot, key, bytes });
          this.bytes += bytes;
        }
        return result;
      }
      if (end <= offset + 1) throw new ReadError(413, "item_too_large");
      end = offset + Math.floor((end - offset) / 2);
    }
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
      const params = query(path, url.searchParams);
      const scopeFilters = Object.fromEntries(Object.entries(params).filter(([k]) => scopes.includes(k)));
      const scope = digest([principal, scopeFilters]);
      const head = this.head();
      const checkpoint = (current: CoordinationHead): Checkpoint => ({
        head: current, scope,
        // A digest of the scoped, joined view catches removals and old memberships too.
        fingerprint: Object.keys(scopeFilters).length ? digest(select(this.projection(current), scopeFilters)) : undefined,
      });
      if (path.endsWith("stream")) {
        const token = String(req.headers["last-event-id"] ?? "").trim() || params.after;
        const start = token ? this.open<Checkpoint>("resume", token) : undefined;
        if (start && start.scope !== scope) throw new ReadError(409, "scope_mismatch");
        if (start) this.validate(start.head, head);
        return this.stream(res, start, checkpoint, restricted);
      }
      const point = params.before ? { head, scope } : checkpoint(head);
      reply(res, 200, path === "head" ? { head, resume: this.seal("resume", point) }
        : this.page(path, params, digest(principal), point));
    } catch (error) {
      if (error instanceof ReadError) return reply(res, error.status, { error: error.message, detail: "Reload from coordination head." });
      return reply(res, 503, { error: "coordination_unavailable" });
    }
  }

  private advance(previous: Checkpoint, checkpoint: (head: CoordinationHead) => Checkpoint): Frame | undefined {
    const head = this.head();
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

  private stream(res: RuntimeHttpResponseLike, start: Checkpoint | undefined, checkpoint: (h: CoordinationHead) => Checkpoint, restricted: () => boolean) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    const reset = (reason: string) => res.end("event: reset\ndata: " + JSON.stringify({ reason }) + "\n\n");
    if (!start) return reset("bootstrap");
    let cursor = start;
    let heartbeat = this.now() + 15_000;
    let timer: ReturnType<typeof setInterval>;
    const stop = () => clearInterval(timer);
    const tick = () => {
      if (res.destroyed || res.writableEnded) return stop();
      try {
        if (restricted()) throw new ReadError(403, "access_revoked");
        const frame = this.advance(cursor, checkpoint);
        if (!frame && this.now() < heartbeat) return;
        const data = frame ? `id: ${this.seal("resume", frame.checkpoint)}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n` : ": heartbeat\n\n";
        if (res.write(data) === false) { stop(); res.end(); return; }
        if (frame) cursor = frame.checkpoint;
        heartbeat = this.now() + 15_000;
      } catch (error) {
        stop();
        reset(error instanceof ReadError ? error.message : "unavailable");
      }
    };
    timer = setInterval(tick, 500);
    res.on("close", stop);
    res.on("error", stop);
    res.write(": connected\n\n");
    tick();
  }
}
