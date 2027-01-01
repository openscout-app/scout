import type { SpineFetchInit, SpineFetchLike, SpineMeta, SpineRequestOptions, SpineTransportConfig } from "./types.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
type BaseErrOpts = { status?: number; code?: string; meta?: SpineMeta; cause?: unknown };

export class SpineError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly meta?: SpineMeta;
  override readonly cause?: unknown;
  constructor(message: string, opts?: BaseErrOpts) {
    super(message);
    this.name = new.target.name;
    this.status = opts?.status;
    this.code = opts?.code;
    this.meta = opts?.meta;
    this.cause = opts?.cause;
  }
}

export class CursorExpiredError extends SpineError {
  readonly after?: number; readonly minSeq?: number; readonly storeEpoch?: string;
  constructor(message: string, opts?: BaseErrOpts & { after?: number; minSeq?: number; storeEpoch?: string }) {
    super(message, { ...opts, status: 410, code: "cursor_expired" });
    this.after = opts?.after; this.minSeq = opts?.minSeq; this.storeEpoch = opts?.storeEpoch;
  }
}

export class StoreEpochMismatchError extends SpineError {
  readonly expectedStore?: string; readonly actualStore?: string; readonly after?: number; readonly headSeq?: number;
  constructor(message: string, opts?: BaseErrOpts & { expectedStore?: string; actualStore?: string; after?: number; headSeq?: number }) {
    super(message, { ...opts, status: 409, code: "store_epoch_mismatch" });
    this.expectedStore = opts?.expectedStore; this.actualStore = opts?.actualStore;
    this.after = opts?.after; this.headSeq = opts?.headSeq;
  }
}

export class UnindexedFilterError extends SpineError {
  readonly collection?: string; readonly filter?: string;
  constructor(message: string, opts?: BaseErrOpts & { collection?: string; filter?: string }) {
    super(message, { ...opts, status: 400, code: "unindexed_filter" });
    this.collection = opts?.collection; this.filter = opts?.filter;
  }
}

export class SpineTransportError extends SpineError {
  readonly retryable: boolean; readonly timedOut: boolean; readonly aborted: boolean;
  constructor(message: string, opts?: BaseErrOpts & { retryable?: boolean; timedOut?: boolean; aborted?: boolean }) {
    super(message, opts);
    this.retryable = opts?.retryable ?? false; this.timedOut = opts?.timedOut ?? false; this.aborted = opts?.aborted ?? false;
  }
}

/** Parses an exact canonical non-negative decimal integer <= `Number.MAX_SAFE_INTEGER` (never rounds). */
export function parseSafeSeq(raw: string | undefined | null): number | undefined {
  const s = raw?.trim() ?? "";
  if (!/^(?:0|[1-9]\d*)$/.test(s)) return undefined;
  const big = BigInt(s);
  return big <= MAX_SAFE_BIGINT ? Number(big) : undefined;
}

export function readSpineMeta(headers: Headers): SpineMeta {
  const rawSeq = headers.get("scout-seq");
  let seq: number | null = null;
  if (rawSeq !== null) {
    const parsed = parseSafeSeq(rawSeq);
    if (parsed === undefined) {
      throw new SpineTransportError(`Malformed or unsafe Scout-Seq header: ${rawSeq}`, { retryable: false });
    }
    seq = parsed;
  }
  const store = headers.get("scout-store")?.trim() || null;
  return { seq, store };
}

export interface RequestErrorContext {
  collection?: string;
  after?: number;
  expectedStore?: string;
  expectIndexedFilter?: boolean;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

export function createSpineStatusError(
  status: number | undefined,
  body: Record<string, unknown>,
  meta: SpineMeta,
  ctx: RequestErrorContext = {},
): SpineError {
  const code = str(body.code) ?? str(body.error);
  const details = body.details && typeof body.details === "object" && !Array.isArray(body.details)
    ? (body.details as Record<string, unknown>)
    : undefined;
  const detail = str(body.message) ?? str(body.error) ?? `Spine request failed${status ? ` with HTTP ${status}` : ""}`;
  if (status === 410 || code === "cursor_expired" || code === "cursor_compacted") {
    return new CursorExpiredError(detail, {
      after: num(body.after) ?? num(details?.after) ?? ctx.after,
      minSeq: num(body.minSeq) ?? num(details?.minSeq),
      storeEpoch: str(body.storeEpoch) ?? meta.store ?? undefined,
      meta,
    });
  }
  if (
    status === 409
    && (code === "idempotency_conflict"
      || code === "stale_lease"
      || code === "immutable_record"
      || code === "immutable_conversation")
  ) {
    return new SpineTransportError(detail, { status: 409, code, meta, retryable: false });
  }
  if (status === 409 || code === "store_epoch_mismatch" || code === "store_mismatch" || code === "cursor_ahead") {
    return new StoreEpochMismatchError(detail, {
      expectedStore: str(body.expectedStore) ?? ctx.expectedStore,
      actualStore: str(body.actualStore) ?? str(body.storeEpoch) ?? str(body.storeId) ?? meta.store ?? undefined,
      after: num(body.after) ?? num(details?.after) ?? ctx.after,
      headSeq: num(body.headSeq) ?? num(body.seq) ?? num(details?.seq) ?? meta.seq ?? undefined,
      meta,
    });
  }
  if (status === 400 && (code === "unindexed_filter" || (ctx.expectIndexedFilter && !code))) {
    return new UnindexedFilterError(detail, {
      collection: ctx.collection,
      filter: str(body.filter) ?? str(details?.filterKey),
      meta,
    });
  }
  return new SpineTransportError(detail, { status, code, meta, retryable: status === undefined || status === 408 || status === 429 || status >= 500 });
}

export function serializeJsonBody(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError("JSON.stringify returned undefined");
    return serialized;
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    throw new SpineTransportError(`Failed to serialize Spine request body: ${msg}`, { retryable: false, cause });
  }
}

async function parseErrorBody(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text().catch(() => "");
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { message: text };
  } catch {
    return { message: text };
  }
}

interface IsolatedSignal {
  signal: AbortSignal;
  clearTimeoutOnly: () => void;
  cleanup: (abortInternal?: boolean) => void;
  wasTimedOut: () => boolean;
  wasCallerAborted: () => boolean;
}

/** Per-request AbortController isolated from both caller and sibling requests. */
function createIsolatedSignal(callerSignal?: AbortSignal, timeoutMs?: number): IsolatedSignal {
  const controller = new AbortController();
  let timedOut = false, callerAborted = false, timer: ReturnType<typeof setTimeout> | undefined;
  const onCallerAbort = () => { callerAborted = true; controller.abort(callerSignal?.reason ?? new Error("Request aborted by caller")); };
  if (callerSignal) callerSignal.aborted ? onCallerAbort() : callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  if (!controller.signal.aborted && timeoutMs && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => { timedOut = true; controller.abort(new Error(`Spine request timed out after ${timeoutMs}ms`)); }, timeoutMs);
  }
  const clearTimeoutOnly = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const cleanup = (abortInternal = false) => {
    clearTimeoutOnly();
    callerSignal?.removeEventListener("abort", onCallerAbort);
    if (abortInternal && !controller.signal.aborted) controller.abort();
  };
  return {
    signal: controller.signal, clearTimeoutOnly, cleanup,
    wasTimedOut: () => timedOut, wasCallerAborted: () => callerAborted || Boolean(callerSignal?.aborted),
  };
}

export interface SpineJsonResult<T = unknown> { data: T; meta: SpineMeta; status: number; }
type StreamingResponse = Response & { body: ReadableStream<Uint8Array> };
const hasStream = (response: Response): response is StreamingResponse => response.body !== null;
export interface SpineStreamResult { response: StreamingResponse; meta: SpineMeta; cleanup: () => void; }

export class SpineTransport {
  readonly socketPath?: string;
  readonly baseUrl?: string;
  readonly timeoutMs: number;
  private readonly defaultHeaders: Record<string, string>;
  private readonly fetchImpl: SpineFetchLike;

  constructor(config: SpineTransportConfig) {
    this.socketPath = config.socketPath?.trim() || undefined;
    this.baseUrl = config.baseUrl?.trim().replace(/\/+$/, "") || undefined;
    if (!this.socketPath && !this.baseUrl) throw new SpineTransportError("SpineTransport requires either socketPath or baseUrl");
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultHeaders = { ...config.headers };
    this.fetchImpl = config.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  private wrapError(error: unknown, isolated: IsolatedSignal): SpineError {
    if (error instanceof SpineError) return error;
    if (isolated.wasCallerAborted()) return new SpineTransportError("Spine request aborted by caller", { aborted: true, cause: error });
    if (isolated.wasTimedOut()) return new SpineTransportError("Spine request timed out", { timedOut: true, retryable: true, cause: error });
    return new SpineTransportError(`Spine network error: ${error instanceof Error ? error.message : String(error)}`, { retryable: true, cause: error });
  }

  private async open(
    method: string, path: string, extraHeaders: Record<string, string>, isolated: IsolatedSignal, body?: string, ctx?: RequestErrorContext,
  ): Promise<{ response: Response; meta: SpineMeta }> {
    const p = path.startsWith("/") ? path : `/${path}`;
    const url = this.socketPath ? `http://localhost${p}` : `${this.baseUrl}${p}`;
    const headers = new Headers(this.defaultHeaders);
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
    const init: SpineFetchInit = { method, headers, signal: isolated.signal, ...(body !== undefined ? { body } : {}), ...(this.socketPath ? { unix: this.socketPath } : {}) };
    const response = await this.fetchImpl(url, init);
    const meta = readSpineMeta(response.headers);
    if (!response.ok) throw createSpineStatusError(response.status, await parseErrorBody(response), meta, ctx);
    return { response, meta };
  }

  async requestJson<T = unknown>(
    method: string, path: string, opts?: { body?: unknown; rawBody?: string; request?: SpineRequestOptions; context?: RequestErrorContext; validateRaw?: (text: string, meta: SpineMeta) => void },
  ): Promise<SpineJsonResult<T>> {
    const body = opts?.rawBody !== undefined ? opts.rawBody : opts?.body !== undefined ? serializeJsonBody(opts.body) : undefined;
    const isolated = createIsolatedSignal(opts?.request?.signal, opts?.request?.timeoutMs ?? this.timeoutMs);
    try {
      const headers: Record<string, string> = { accept: "application/json", ...opts?.request?.headers };
      if (body !== undefined) headers["content-type"] ??= "application/json";
      const { response, meta } = await this.open(method, path, headers, isolated, body, opts?.context);
      const text = await response.text();
      if (text.length > 0) opts?.validateRaw?.(text, meta);
      try { return { data: (text.length > 0 ? JSON.parse(text) : undefined) as T, meta, status: response.status }; }
      catch (cause) { throw new SpineTransportError("Spine returned malformed JSON response", { status: response.status, meta, cause }); }
    } catch (error) { throw this.wrapError(error, isolated); }
    finally { isolated.cleanup(); }
  }

  async openStream(path: string, opts?: { request?: SpineRequestOptions; context?: RequestErrorContext }): Promise<SpineStreamResult> {
    const isolated = createIsolatedSignal(opts?.request?.signal, opts?.request?.timeoutMs ?? this.timeoutMs);
    try {
      const headers = { ...opts?.request?.headers, accept: "text/event-stream", "cache-control": "no-cache" };
      const { response, meta } = await this.open("GET", path, headers, isolated, undefined, opts?.context);
      if (!hasStream(response)) throw new SpineTransportError("Spine SSE response had no readable body", { status: response.status, meta, retryable: true });
      isolated.clearTimeoutOnly();
      return { response, meta, cleanup: () => isolated.cleanup(true) };
    } catch (error) { isolated.cleanup(true); throw this.wrapError(error, isolated); }
  }
}
