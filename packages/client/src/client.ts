import {
  CursorExpiredError, SpineError, SpineTransport, SpineTransportError, StoreEpochMismatchError,
  createSpineStatusError, parseSafeSeq, serializeJsonBody,
} from "./transport.js";
import type {
  SpineChangeEvent, SpineChangeOp, SpineChangesParams, SpineChangesResponse, SpineClientConfig, SpineCollection,
  SpineCommandInput, SpineCommandOptions, SpineCommandResponse, SpineCommandRetryOptions, SpineGetOptions, SpineGetResponse,
  SpineHead, SpineHeadResponse, SpineListParams, SpineListResponse, SpineMeta, SpineRequestOptions, SpineStreamChangesParams,
} from "./types.js";

const DEFAULT_CMD_RETRY: Required<SpineCommandRetryOptions> = {
  maxAttempts: 3, initialDelayMs: 50, maxDelayMs: 1_000, backoffFactor: 2,
};

/** Generates an RFC 9562 UUIDv7 string for `POST /v1/spine/commands` `idem` keys. */
export function createIdempotencyKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const now = BigInt(Date.now());
  for (let i = 0; i < 6; i += 1) bytes[i] = Number((now >> BigInt(40 - i * 8)) & 0xffn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const h = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Opt-in helper that populates `idem` via `createIdempotencyKey()` when omitted. */
export const withIdempotencyKey = <TPayload>(
  input: Omit<SpineCommandInput<TPayload>, "idem"> & { idem?: string },
): SpineCommandInput<TPayload> => ({ ...input, idem: input.idem?.trim() || createIdempotencyKey() });

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new SpineTransportError("Operation aborted by caller", { aborted: true }));
    const onAbort = () => { clearTimeout(timer); reject(new SpineTransportError("Operation aborted by caller", { aborted: true })); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function assertStoreEpoch(expected: string | undefined, actual: string | null | undefined, after: number, meta: SpineMeta, headSeq?: number): void {
  if (expected && actual && actual !== expected) {
    throw new StoreEpochMismatchError(`Spine store epoch mismatch: expected ${expected}, got ${actual}`, {
      expectedStore: expected, actualStore: actual, after, headSeq: headSeq ?? meta.seq ?? undefined, meta,
    });
  }
}

/** Parses SSE `id:` of the form `<storeEpoch>:<seq>` or `<seq>` (returns empty on malformed/unsafe values). */
export function parseEventId(rawId: string | undefined): { storeEpoch?: string; seq?: number } {
  if (rawId === undefined) return {};
  const match = /^(?:([^\s]+):)?(0|[1-9]\d*)$/.exec(rawId.trim());
  if (!match) return {};
  const seq = parseSafeSeq(match[2]!);
  if (seq === undefined) return {};
  return match[1] ? { storeEpoch: match[1], seq } : { seq };
}

function parseEventIdStrict(rawId: string | undefined, meta: SpineMeta): { storeEpoch?: string; seq?: number } {
  if (rawId === undefined) return {};
  const trimmed = rawId.trim();
  const match = /^(?:([^\s]+):)?(0|[1-9]\d*)$/.exec(trimmed);
  if (!match) {
    throw new SpineTransportError(`Malformed spine SSE id: ${rawId}`, { meta, retryable: false });
  }
  const seq = parseSafeSeq(match[2]!);
  if (seq === undefined) {
    throw new SpineTransportError(`Unsafe spine sequence number in SSE id: ${trimmed}`, { meta, retryable: false });
  }
  return match[1] ? { storeEpoch: match[1], seq } : { seq };
}

function assertSafeRawJsonSeq(raw: string, meta: SpineMeta): void {
  let depth = 0, i = 0;
  const seen = new Set<string>();
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < raw.length && raw[i] !== '"') i += raw[i] === "\\" ? 2 : 1;
      const rawKey = raw.slice(start, i + 1);
      i += 1;
      if (depth === 1) {
        let j = i;
        while (j < raw.length && /\s/.test(raw[j]!)) j += 1;
        if (raw[j] === ":") {
          let decoded: unknown;
          try { decoded = JSON.parse(rawKey); } catch { decoded = undefined; }
          if (decoded === "seq" || decoded === "storeEpoch" || decoded === "storeId") {
            if (seen.has(decoded)) {
              throw new SpineTransportError(`Duplicate spine ${decoded} key in JSON payload`, { meta, retryable: false });
            }
            seen.add(decoded);
            if (decoded === "seq" || decoded === "storeEpoch") {
              j += 1;
              while (j < raw.length && /\s/.test(raw[j]!)) j += 1;
              if (decoded === "seq" || raw[j] !== '"') {
                const valStart = j;
                while (j < raw.length && !/[\s,}\]]/.test(raw[j]!)) j += 1;
                const token = raw.slice(valStart, j);
                if (!/^(?:0|[1-9]\d*)$/.test(token) || parseSafeSeq(token) === undefined) {
                  throw new SpineTransportError(`Invalid or unsafe spine ${decoded} token: ${token}`, { meta, retryable: false });
                }
                i = j;
              }
            }
          }
        }
      }
    } else {
      if (ch === "{" || ch === "[") depth += 1;
      else if (ch === "}" || ch === "]") depth -= 1;
      i += 1;
    }
  }
}

export const formatEventId = (storeEpoch: string | undefined, seq: number): string =>
  storeEpoch ? `${storeEpoch}:${seq}` : String(seq);

function resolveStoreProvenance(
  raw: Record<string, unknown>,
  expectedStore: string | null | undefined,
  meta: SpineMeta | undefined,
  label: string,
): { storeId: string; storeEpoch: string } {
  const expected = expectedStore?.trim() || "";
  let bodyStoreId = "";
  if (raw.storeId !== undefined) {
    if (typeof raw.storeId !== "string" || raw.storeId.trim().length === 0) {
      throw new SpineTransportError(`Invalid spine ${label} storeId`, { meta, retryable: false });
    }
    bodyStoreId = raw.storeId.trim();
  }
  let bodyStoreEpoch = "";
  const numericEpoch = typeof raw.storeEpoch === "number";
  if (raw.storeEpoch !== undefined) {
    if (typeof raw.storeEpoch === "string") {
      if (raw.storeEpoch.trim().length === 0) {
        throw new SpineTransportError(`Invalid spine ${label} storeEpoch`, { meta, retryable: false });
      }
      bodyStoreEpoch = raw.storeEpoch.trim();
    } else if (numericEpoch) {
      if (!Number.isSafeInteger(raw.storeEpoch as number) || (raw.storeEpoch as number) < 0) {
        throw new SpineTransportError(`Invalid spine ${label} storeEpoch: ${String(raw.storeEpoch)}`, { meta, retryable: false });
      }
      bodyStoreEpoch = String(raw.storeEpoch);
    } else {
      throw new SpineTransportError(`Invalid spine ${label} storeEpoch type`, { meta, retryable: false });
    }
  }

  let storeEpoch: string;
  if (bodyStoreId && bodyStoreEpoch) {
    const composite = `${bodyStoreId}:${bodyStoreEpoch}`;
    if (expected) {
      if (expected === composite) storeEpoch = composite;
      else if (!numericEpoch && bodyStoreId === bodyStoreEpoch && expected === bodyStoreEpoch) storeEpoch = bodyStoreEpoch;
      else {
        throw new SpineTransportError(
          `Contradictory ${label} store metadata: expected ${expected}, storeId ${bodyStoreId}, storeEpoch ${bodyStoreEpoch}`,
          { meta, retryable: false },
        );
      }
    } else if (numericEpoch) {
      storeEpoch = composite;
    } else if (bodyStoreId === bodyStoreEpoch) {
      storeEpoch = bodyStoreEpoch;
    } else {
      throw new SpineTransportError(`Contradictory ${label} storeId (${bodyStoreId}) and storeEpoch (${bodyStoreEpoch})`, { meta, retryable: false });
    }
  } else if (bodyStoreEpoch || bodyStoreId) {
    const declared = bodyStoreEpoch || bodyStoreId;
    if (expected) {
      const ok = numericEpoch ? (expected === declared || expected.endsWith(`:${declared}`)) : expected === declared;
      if (!ok) {
        throw new SpineTransportError(`Contradictory ${label} storeEpoch: expected ${expected} !== body ${declared}`, { meta, retryable: false });
      }
      storeEpoch = expected;
    } else {
      storeEpoch = declared;
    }
  } else {
    storeEpoch = expected;
  }
  return { storeId: bodyStoreId || storeEpoch, storeEpoch };
}

function normalizeChangeEvent<T>(
  raw: Record<string, unknown>, fallbackStore: string, parsedId?: { storeEpoch?: string; seq?: number }, meta?: SpineMeta,
): SpineChangeEvent<T> {
  let seq: number;
  if (raw.seq !== undefined) {
    if (typeof raw.seq !== "number" || !Number.isSafeInteger(raw.seq) || raw.seq < 0) {
      throw new SpineTransportError(`Unsafe spine sequence number in change event: ${String(raw.seq)}`, { meta, retryable: false });
    }
    seq = raw.seq;
  } else if (parsedId?.seq !== undefined) {
    seq = parsedId.seq;
  } else {
    throw new SpineTransportError("Spine change event is missing a valid sequence number", { meta, retryable: false });
  }
  if (parsedId?.seq !== undefined && raw.seq !== undefined && parsedId.seq !== seq) {
    throw new SpineTransportError(`Contradictory SSE id seq (${parsedId.seq}) and body seq (${seq})`, { meta, retryable: false });
  }
  let expectedStore = parsedId?.storeEpoch || fallbackStore;
  if (
    parsedId?.storeEpoch
    && /^\d+$/.test(parsedId.storeEpoch)
    && fallbackStore
    && fallbackStore.endsWith(`:${parsedId.storeEpoch}`)
  ) {
    expectedStore = fallbackStore;
  }
  const { storeEpoch } = resolveStoreProvenance(raw, expectedStore, meta, "change event");
  const op: SpineChangeOp = raw.op === "delete" || raw.op === "del" || raw.op === "remove" || raw.op === "tombstone"
    ? "delete" : raw.op === "invalidate" ? "invalidate" : "upsert";
  const recordIsRefOnly = Boolean(
    raw.record && typeof raw.record === "object" && !Array.isArray(raw.record) && (raw.record as Record<string, unknown>).refOnly === true,
  );
  const refOnly = Boolean(raw.refOnly) || recordIsRefOnly;
  const rev = typeof raw.rev === "number" && Number.isSafeInteger(raw.rev) && raw.rev >= 0 ? raw.rev : seq;
  return {
    seq, storeEpoch, eventId: formatEventId(storeEpoch || undefined, seq),
    collection: String(raw.collection ?? raw.coll ?? "") as SpineCollection,
    id: String(raw.id ?? raw.recordId ?? ""),
    rev, op, ts: typeof raw.ts === "number" ? raw.ts : undefined, idem: typeof raw.idem === "string" ? raw.idem : undefined,
    refOnly, record: refOnly || op === "delete" ? undefined : (raw.record as T | undefined),
  };
}

interface RawSseFrame { event: string; id?: string; data: string; retryMs?: number; }

async function* parseSseFrames(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<RawSseFrame> {
  const reader = body.getReader();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  if (signal) signal.aborted ? onAbort() : signal.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder("utf-8");
  let buf = "", event = "message", id: string | undefined, data: string[] = [], retryMs: number | undefined, pendingCR = false;

  const applyLine = (line: string) => {
    if (!line || line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let val = colon === -1 ? "" : line.slice(colon + 1);
    if (val.startsWith(" ")) val = val.slice(1);
    if (field === "data") data.push(val);
    else if (field === "id" && !val.includes("\0")) id = val;
    else if (field === "event") event = val;
    else if (field === "retry" && /^\d+$/.test(val)) retryMs = Number(val);
  };

  const flush = (): RawSseFrame | undefined => {
    if (data.length === 0 && id === undefined && event === "message" && retryMs === undefined) return undefined;
    const frame: RawSseFrame = { event: event || "message", id, data: data.join("\n"), retryMs };
    event = "message"; id = undefined; data = []; retryMs = undefined;
    return frame;
  };

  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (signal?.aborted) return;
      let chunk = done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (chunk.length > 0 && pendingCR) {
        pendingCR = false;
        if (chunk[0] === "\n") chunk = chunk.slice(1);
      }
      buf += chunk;
      for (let idx = buf.search(/\r\n|\n|\r/); idx !== -1; idx = buf.search(/\r\n|\n|\r/)) {
        if (signal?.aborted) return;
        const line = buf.slice(0, idx);
        const isCR = buf[idx] === "\r";
        const isCRLF = isCR && buf[idx + 1] === "\n";
        if (isCR && idx === buf.length - 1 && !done) pendingCR = true;
        buf = buf.slice(idx + (isCRLF ? 2 : 1));
        if (line.length === 0) {
          const f = flush();
          if (f) {
            if (signal?.aborted) return;
            yield f;
            if (signal?.aborted) return;
          }
        } else {
          applyLine(line);
        }
      }
      if (done) break;
    }
    if (signal?.aborted) return;
    if (buf.length > 0) applyLine(buf);
    const trailing = flush();
    if (trailing && (trailing.data.length > 0 || trailing.retryMs !== undefined)) yield trailing;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
  }
}

export class SpineClient {
  readonly transport: SpineTransport;
  private readonly commandRetry: Required<SpineCommandRetryOptions>;

  constructor(config: SpineClientConfig) {
    this.transport = new SpineTransport(config);
    this.commandRetry = { ...DEFAULT_CMD_RETRY, ...config.commandRetry };
  }

  /** R1: `GET /v1/spine/head` */
  async head(options?: SpineRequestOptions): Promise<SpineHeadResponse> {
    const { data, meta } = await this.transport.requestJson<Record<string, unknown>>("GET", "/v1/spine/head", {
      request: options, validateRaw: assertSafeRawJsonSeq,
    });
    const rawSeq = data.seq;
    let seq: number;
    if (rawSeq !== undefined) {
      if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq) || rawSeq < 0) {
        throw new SpineTransportError(`Invalid spine /v1/spine/head seq: ${String(rawSeq)}`, { meta, retryable: false });
      }
      if (meta.seq !== null && meta.seq !== rawSeq) {
        throw new SpineTransportError(`Contradictory /v1/spine/head seq: header ${meta.seq} !== body ${rawSeq}`, { meta, retryable: false });
      }
      seq = rawSeq;
    } else if (meta.seq !== null) {
      seq = meta.seq;
    } else {
      throw new SpineTransportError("Spine /v1/spine/head response is missing a valid seq", { meta, retryable: false });
    }
    const { storeId, storeEpoch } = resolveStoreProvenance(data, meta.store, meta, "/v1/spine/head");
    const head: SpineHead = {
      nodeId: String(data.nodeId ?? ""), storeId, storeEpoch, seq,
      minSeq: typeof data.minSeq === "number" && Number.isSafeInteger(data.minSeq) && data.minSeq >= 0 ? data.minSeq : 0,
      schema: typeof data.schema === "number" || typeof data.schema === "string"
        ? data.schema
        : typeof data.schemaVersion === "number"
          ? data.schemaVersion
          : 1,
    };
    return { head, meta };
  }

  /** R2: `GET /v1/spine/<collection>?<indexed-filter>&before=&limit=` (`node` list routes to `/v1/spine/nodes`) */
  async list<T = unknown>(collection: SpineCollection, params: SpineListParams = {}, options?: SpineRequestOptions): Promise<SpineListResponse<T>> {
    const query = new URLSearchParams();
    if (params.filter) for (const [k, v] of Object.entries(params.filter)) if (v !== undefined && v !== null) query.set(k, String(v));
    if (params.before !== undefined) query.set("before", String(params.before));
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    const qs = query.toString();
    const listSegment = collection === "node" ? "nodes" : collection;
    const { data, meta } = await this.transport.requestJson<Record<string, unknown>>(
      "GET", `/v1/spine/${encodeURIComponent(listSegment)}${qs ? `?${qs}` : ""}`,
      { request: options, context: { collection, expectIndexedFilter: true } },
    );
    const items = Array.isArray(data.items) ? (data.items as T[]) : Array.isArray(data) ? (data as T[]) : [];
    const rawNext = data.nextBefore ?? data.nextCursor;
    const nextBefore = typeof rawNext === "string" ? rawNext : typeof rawNext === "number" ? String(rawNext) : undefined;
    return { items, nextBefore, hasMore: typeof data.hasMore === "boolean" ? data.hasMore : nextBefore !== undefined, meta };
  }

  /** R3: `GET /v1/spine/<collection>/<id>` */
  async get<T = unknown>(collection: SpineCollection, id: string, options?: SpineGetOptions): Promise<SpineGetResponse<T>> {
    const suffix = options?.hydrate ? "?hydrate=1" : "";
    const { data, meta } = await this.transport.requestJson<unknown>(
      "GET", `/v1/spine/${encodeURIComponent(collection)}/${encodeURIComponent(id)}${suffix}`, { request: options, context: { collection } },
    );
    const record = data && typeof data === "object" && !Array.isArray(data) && "record" in data ? (data as { record: T }).record : (data as T);
    return { record, meta };
  }

  /** R4: `GET /v1/spine/changes?after=<seq>&limit=` */
  async changes<T = unknown>(params: SpineChangesParams, options?: SpineRequestOptions): Promise<SpineChangesResponse<T>> {
    const query = new URLSearchParams({ after: String(params.after) });
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    const headers = params.storeEpoch ? { ...options?.headers, "Scout-Store": params.storeEpoch } : options?.headers;
    const { data, meta } = await this.transport.requestJson<Record<string, unknown>>("GET", `/v1/spine/changes?${query.toString()}`, {
      request: { ...options, headers }, context: { after: params.after, expectedStore: params.storeEpoch },
    });
    assertStoreEpoch(params.storeEpoch, meta.store, params.after, meta);
    const fallbackStore = meta.store ?? params.storeEpoch ?? "";
    const rawList = Array.isArray(data.changes) ? data.changes : Array.isArray(data.items) ? data.items : [];
    const changes = rawList
      .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"))
      .map((row) => normalizeChangeEvent<T>(row, fallbackStore, undefined, meta));
    const lastSeq = changes.length > 0 ? changes[changes.length - 1]!.seq : undefined;
    const nextAfter = typeof data.nextAfter === "number"
      ? data.nextAfter
      : typeof data.lastSeq === "number"
        ? data.lastSeq
        : lastSeq;
    return { changes, nextAfter, hasMore: Boolean(data.hasMore), meta };
  }

  /** R5: `GET /v1/spine/changes/stream?after=<seq>` with `Last-Event-ID` reconnect and `410`/`409` surfacing. */
  async *streamChanges<T = unknown>(params: SpineStreamChangesParams): AsyncIterable<SpineChangeEvent<T>> {
    const reconnect = params.reconnect ?? true;
    const initialRetryMs = params.initialRetryMs ?? 100;
    const maxRetryMs = params.maxRetryMs ?? 5_000;
    const maxAttempts = params.maxReconnectAttempts ?? Number.POSITIVE_INFINITY;
    const jitterRatio = Math.min(1, Math.max(0, params.jitterRatio ?? 0.2));
    let cursorSeq = params.after, currentStore = params.storeEpoch, connectedOnce = false, attempts = 0, serverRetryMs: number | undefined;

    while (!params.signal?.aborted) {
      const headers: Record<string, string> = {};
      if (connectedOnce || currentStore) headers["Last-Event-ID"] = formatEventId(currentStore, cursorSeq);
      if (currentStore) headers["Scout-Store"] = currentStore;
      let cleanup: (() => void) | undefined, bodyToCancel: ReadableStream<Uint8Array> | null = null, reconnectError: Error | undefined;
      try {
        const stream = await this.transport.openStream(`/v1/spine/changes/stream?after=${encodeURIComponent(String(cursorSeq))}`, {
          request: { signal: params.signal, headers }, context: { after: cursorSeq, expectedStore: currentStore },
        });
        cleanup = stream.cleanup;
        bodyToCancel = stream.response.body;
        assertStoreEpoch(currentStore, stream.meta.store, cursorSeq, stream.meta);
        currentStore ??= stream.meta.store ?? undefined;
        connectedOnce = true;

        for await (const frame of parseSseFrames(stream.response.body!, params.signal)) {
          if (frame.retryMs !== undefined) serverRetryMs = frame.retryMs;
          if (frame.event === "reset" || frame.event === "error") {
            let body: Record<string, unknown> = { message: frame.data || `Spine stream ${frame.event}` };
            try { const v = JSON.parse(frame.data); if (v && typeof v === "object") body = v as Record<string, unknown>; } catch {}
            throw createSpineStatusError(typeof body.status === "number" ? body.status : undefined, body, stream.meta, { after: cursorSeq, expectedStore: currentStore });
          }
          if (!frame.data) continue;
          assertSafeRawJsonSeq(frame.data, stream.meta);
          let parsed: unknown;
          try { parsed = JSON.parse(frame.data); } catch (cause) {
            throw new SpineTransportError("Malformed JSON in Spine SSE frame", { meta: stream.meta, retryable: true, cause });
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          const parsedId = parseEventIdStrict(frame.id, stream.meta);
          const event = normalizeChangeEvent<T>(parsed as Record<string, unknown>, currentStore ?? stream.meta.store ?? "", parsedId, stream.meta);
          if (stream.meta.store && event.storeEpoch && event.storeEpoch !== stream.meta.store) {
            throw new SpineTransportError(
              `Contradictory SSE response: header Scout-Store (${stream.meta.store}) !== event storeEpoch (${event.storeEpoch})`,
              { meta: stream.meta, retryable: false },
            );
          }
          assertStoreEpoch(currentStore, event.storeEpoch, cursorSeq, stream.meta, event.seq);
          if (!currentStore && event.storeEpoch) currentStore = event.storeEpoch;
          if (event.seq <= cursorSeq) continue;
          attempts = 0;
          if (params.signal?.aborted) return;
          cursorSeq = event.seq;
          yield event;
        }
        if (params.signal?.aborted || !reconnect) return;
      } catch (error) {
        const fatal = error instanceof CursorExpiredError || error instanceof StoreEpochMismatchError
          || (error instanceof SpineTransportError && (!error.retryable || error.aborted))
          || (error instanceof SpineError && !(error instanceof SpineTransportError))
          || params.signal?.aborted || !reconnect;
        if (fatal) throw error;
        reconnectError = error instanceof Error ? error : new Error(String(error));
      } finally {
        cleanup?.();
        if (bodyToCancel && !bodyToCancel.locked) void bodyToCancel.cancel().catch(() => {});
      }

      attempts += 1;
      if (attempts > maxAttempts) { if (reconnectError) throw reconnectError; return; }
      const base = serverRetryMs !== undefined ? Math.min(maxRetryMs, serverRetryMs) : Math.min(maxRetryMs, initialRetryMs * 2 ** (attempts - 1));
      const delayMs = Math.round(base + base * jitterRatio * Math.random());
      params.onReconnect?.({ attempt: attempts, delayMs, after: cursorSeq, storeEpoch: currentStore, error: reconnectError });
      await sleep(delayMs, params.signal);
    }
  }

  /** W1: `POST /v1/spine/commands` with mandatory `idem` and safe retry on transient network/5xx failure. */
  async command<TResult = unknown, TPayload = unknown>(
    input: SpineCommandInput<TPayload>, options?: SpineCommandOptions,
  ): Promise<SpineCommandResponse<TResult>> {
    const idem = input.idem?.trim();
    if (!idem) throw new SpineTransportError("POST /v1/spine/commands requires a non-empty idempotency key (idem)");
    // Serialize once before retrying so local JSON errors fail fast and caller mutations cannot alter wire bytes.
    const rawBody = serializeJsonBody({
      operation: input.operation, payload: input.payload, idem,
      ...(input.requesterId !== undefined ? { requesterId: input.requesterId } : {}),
    });
    const retry = { ...this.commandRetry, ...options?.retry };
    const maxAttempts = Math.max(1, retry.maxAttempts);
    const headers = { ...options?.headers, "Idempotency-Key": idem };

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const { data, meta } = await this.transport.requestJson<Record<string, unknown>>("POST", "/v1/spine/commands", {
          rawBody, request: { ...options, headers },
        });
        return {
          seq: typeof data.seq === "number" ? data.seq : (meta.seq ?? 0),
          record: data.record as TResult,
          deduplicated: typeof data.deduplicated === "boolean"
            ? data.deduplicated
            : typeof data.replayed === "boolean"
              ? data.replayed
              : undefined,
          meta,
        };
      } catch (error) {
        lastError = error;
        const canRetry = attempt < maxAttempts && error instanceof SpineTransportError && error.retryable && !error.aborted && !options?.signal?.aborted;
        if (!canRetry) throw error;
        await sleep(Math.min(retry.maxDelayMs, Math.round(retry.initialDelayMs * retry.backoffFactor ** (attempt - 1))), options?.signal);
      }
    }
    throw lastError;
  }
}

export const createSpineClient = (config: SpineClientConfig): SpineClient => new SpineClient(config);
