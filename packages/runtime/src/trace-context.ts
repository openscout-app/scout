import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

import type { AskTrace } from "@openscout/protocol";

/**
 * End-to-end W3C Trace Context propagation and opt-in OTLP/HTTP span export.
 *
 * Every process and network boundary in Scout follows one uniform rule:
 * 1. Extract an inbound W3C `traceparent` (from HTTP headers, `TRACEPARENT` env,
 *    or an invocation's creation-time `AskTrace`).
 * 2. Run work inside an active `AsyncLocalStorage` child span.
 * 3. Inject the active child span's `traceparent` on every outbound boundary
 *    (mesh peer HTTP requests, hook/CLI HTTP requests, and child harness env).
 *
 * When `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT` is
 * set (for example a local Jaeger all-in-one on `http://127.0.0.1:4318`), spans
 * export asynchronously via standard OTLP/HTTP JSON. When unset, zero network
 * calls and zero background timers are created.
 */

export const W3C_TRACEPARENT_HEADER = "traceparent";
export const W3C_TRACESTATE_HEADER = "tracestate";
export const W3C_TRACEPARENT_ENV = "TRACEPARENT";
export const W3C_TRACESTATE_ENV = "TRACESTATE";

export type W3CTraceContext = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  /** W3C trace-flags byte; bit 0 (0x01) is sampled. */
  traceFlags: number;
  traceState?: string;
};

export type TraceSpanKind = "INTERNAL" | "SERVER" | "CLIENT" | "PRODUCER" | "CONSUMER";
export type TraceSpanStatusCode = "UNSET" | "OK" | "ERROR";
export type TraceAttributeValue = string | number | boolean;

export type RecordedTraceSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: TraceSpanKind;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  status: { code: TraceSpanStatusCode; message?: string };
  attributes: Record<string, TraceAttributeValue>;
};

export type ActiveTraceSpan = {
  readonly context: W3CTraceContext;
  readonly traceparent: string;
  setAttribute(key: string, value: TraceAttributeValue | undefined): void;
  setAttributes(attributes: Record<string, TraceAttributeValue | undefined>): void;
  setStatus(code: TraceSpanStatusCode, message?: string): void;
};

export type TraceSpanSink = (span: RecordedTraceSpan) => void;

const traceStorage = new AsyncLocalStorage<W3CTraceContext>();
const spanSinks = new Set<TraceSpanSink>();

function isNonzeroHex(value: unknown, length: number): value is string {
  return typeof value === "string"
    && value.length === length
    && /^[0-9a-f]+$/u.test(value)
    && !/^0+$/u.test(value);
}

/**
 * Parse a W3C Trace Context `traceparent` string (`00-<traceId>-<spanId>-<flags>`).
 * Rejects version `ff`, all-zero IDs, uppercase hex, and malformed version-00 tails.
 */
export function parseTraceparent(value: unknown, traceState?: string): W3CTraceContext | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/u.exec(trimmed);
  if (!match) return undefined;
  const [, version, traceId, spanId, flagsHex, tail] = match;
  if (version === "ff" || (version === "00" && tail)) return undefined;
  if (!isNonzeroHex(traceId, 32) || !isNonzeroHex(spanId, 16)) return undefined;
  const traceFlags = Number.parseInt(flagsHex!, 16);
  const cleanState = typeof traceState === "string" && traceState.trim() ? traceState.trim().slice(0, 512) : undefined;
  return {
    traceId,
    spanId,
    traceFlags,
    ...(cleanState ? { traceState: cleanState } : {}),
  };
}

/** Format a W3C Trace Context `traceparent` header value. */
export function formatTraceparent(context: Pick<W3CTraceContext, "traceId" | "spanId" | "traceFlags">): string {
  const flags = (context.traceFlags & 0xff).toString(16).padStart(2, "0");
  return `00-${context.traceId}-${context.spanId}-${flags}`;
}

export function createRootTraceContext(traceFlags = 1): W3CTraceContext {
  return {
    traceId: randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex"),
    traceFlags,
  };
}

export function createChildTraceContext(parent: W3CTraceContext): W3CTraceContext {
  return {
    traceId: parent.traceId,
    spanId: randomBytes(8).toString("hex"),
    parentSpanId: parent.spanId,
    traceFlags: parent.traceFlags,
    ...(parent.traceState ? { traceState: parent.traceState } : {}),
  };
}

/** Convert an invocation's stored `AskTrace` into a W3C trace context. */
export function traceContextFromAskTrace(trace: AskTrace | undefined, traceFlags = 1): W3CTraceContext | undefined {
  if (!trace || !isNonzeroHex(trace.traceId, 32) || !isNonzeroHex(trace.spanId, 16)) return undefined;
  return {
    traceId: trace.traceId,
    spanId: trace.spanId,
    ...(isNonzeroHex(trace.parentSpanId, 16) ? { parentSpanId: trace.parentSpanId } : {}),
    traceFlags,
  };
}

function firstHeaderValue(
  headers: Record<string, string | string[] | undefined> | Headers,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const direct = headers[name] ?? headers[name.toLowerCase()];
  if (typeof direct === "string") return direct;
  if (Array.isArray(direct) && typeof direct[0] === "string") return direct[0];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  }
  return undefined;
}

export function extractTraceContextFromHeaders(
  headers: Record<string, string | string[] | undefined> | Headers | undefined,
): W3CTraceContext | undefined {
  if (!headers) return undefined;
  const raw = firstHeaderValue(headers, W3C_TRACEPARENT_HEADER);
  const state = firstHeaderValue(headers, W3C_TRACESTATE_HEADER);
  return parseTraceparent(raw, state);
}

export function extractTraceContextFromEnv(
  env: Record<string, string | undefined> = process.env,
): W3CTraceContext | undefined {
  const raw = env[W3C_TRACEPARENT_ENV] ?? env[W3C_TRACEPARENT_HEADER];
  const state = env[W3C_TRACESTATE_ENV] ?? env[W3C_TRACESTATE_HEADER];
  return parseTraceparent(raw, state);
}

/** Active W3C trace context in the current async execution flow, if any. */
export function currentTraceContext(): W3CTraceContext | undefined {
  return traceStorage.getStore();
}

/** Formatted `traceparent` header for the current async execution flow, if any. */
export function currentTraceparent(): string | undefined {
  const ctx = currentTraceContext();
  return ctx ? formatTraceparent(ctx) : undefined;
}

/** Run `fn` with an explicit active W3C trace context. */
export function withTraceContext<T>(context: W3CTraceContext | undefined, fn: () => T): T {
  if (!context) return fn();
  return traceStorage.run(context, fn);
}

/**
 * Inject the active (or supplied) W3C trace context into an outbound header map.
 * Never overwrites an explicit `traceparent` header already set by the caller.
 */
export function injectTraceHeaders(
  headers: Headers | Record<string, string>,
  context: W3CTraceContext | undefined = currentTraceContext(),
): void {
  if (!context) return;
  const headerValue = formatTraceparent(context);
  if (headers instanceof Headers) {
    if (!headers.has(W3C_TRACEPARENT_HEADER)) headers.set(W3C_TRACEPARENT_HEADER, headerValue);
    if (context.traceState && !headers.has(W3C_TRACESTATE_HEADER)) {
      headers.set(W3C_TRACESTATE_HEADER, context.traceState);
    }
    return;
  }
  const hasTraceparent = Object.keys(headers).some((key) => key.toLowerCase() === W3C_TRACEPARENT_HEADER);
  if (!hasTraceparent) headers[W3C_TRACEPARENT_HEADER] = headerValue;
  if (context.traceState) {
    const hasState = Object.keys(headers).some((key) => key.toLowerCase() === W3C_TRACESTATE_HEADER);
    if (!hasState) headers[W3C_TRACESTATE_HEADER] = context.traceState;
  }
}

/** Register a span sink (for OTLP export or tests). Returns an unsubscribe callback. */
export function registerTraceSpanSink(sink: TraceSpanSink): () => void {
  spanSinks.add(sink);
  return () => { spanSinks.delete(sink); };
}

export type StartSpanOptions = {
  name: string;
  kind?: TraceSpanKind;
  /** Explicit parent context; falls back to `currentTraceContext()`, else creates a new root trace. */
  parent?: W3CTraceContext;
  attributes?: Record<string, TraceAttributeValue | undefined>;
  nowMs?: () => number;
};

function toUnixNano(ms: number): string {
  return (BigInt(Math.floor(ms)) * 1_000_000n).toString();
}

/**
 * Run `fn` inside a child W3C trace span, automatically propagating the new
 * span as `currentTraceContext()` and emitting a `RecordedTraceSpan` to any
 * registered sinks when `fn` completes or throws.
 */
export async function withTraceSpan<T>(
  options: StartSpanOptions,
  fn: (span: ActiveTraceSpan) => Promise<T> | T,
): Promise<T> {
  const parent = options.parent ?? currentTraceContext();
  const context = parent ? createChildTraceContext(parent) : createRootTraceContext();
  const traceparent = formatTraceparent(context);
  const nowMs = options.nowMs ?? Date.now;
  const startedMs = nowMs();
  const attributes: Record<string, TraceAttributeValue> = {};
  if (options.attributes) {
    for (const [key, value] of Object.entries(options.attributes)) {
      if (value !== undefined) attributes[key] = value;
    }
  }
  let status: { code: TraceSpanStatusCode; message?: string } = { code: "UNSET" };
  const span: ActiveTraceSpan = {
    context,
    traceparent,
    setAttribute(key, value) {
      if (value !== undefined) attributes[key] = value;
    },
    setAttributes(next) {
      for (const [key, value] of Object.entries(next)) {
        if (value !== undefined) attributes[key] = value;
      }
    },
    setStatus(code, message) {
      status = message ? { code, message } : { code };
    },
  };

  try {
    const result = await traceStorage.run(context, () => fn(span));
    if (status.code === "UNSET") status = { code: "OK" };
    return result;
  } catch (error) {
    status = { code: "ERROR", message: error instanceof Error ? error.message : String(error) };
    throw error;
  } finally {
    if (spanSinks.size > 0) {
      const endedMs = Math.max(startedMs, nowMs());
      const recorded: RecordedTraceSpan = {
        traceId: context.traceId,
        spanId: context.spanId,
        ...(context.parentSpanId ? { parentSpanId: context.parentSpanId } : {}),
        name: options.name,
        kind: options.kind ?? "INTERNAL",
        startTimeUnixNano: toUnixNano(startedMs),
        endTimeUnixNano: toUnixNano(endedMs),
        durationMs: endedMs - startedMs,
        status,
        attributes,
      };
      for (const sink of spanSinks) {
        try { sink(recorded); } catch { /* tracing sinks never break callers */ }
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Opt-in OTLP/HTTP JSON exporter                                             */
/* -------------------------------------------------------------------------- */

const OTLP_SPAN_KIND: Record<TraceSpanKind, number> = {
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
  PRODUCER: 4,
  CONSUMER: 5,
};

const OTLP_STATUS_CODE: Record<TraceSpanStatusCode, number> = {
  UNSET: 0,
  OK: 1,
  ERROR: 2,
};

function otlpAttributes(attributes: Record<string, TraceAttributeValue>): Array<{
  key: string;
  value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean };
}> {
  return Object.entries(attributes).map(([key, value]) => {
    if (typeof value === "boolean") return { key, value: { boolValue: value } };
    if (typeof value === "number") {
      return Number.isInteger(value)
        ? { key, value: { intValue: String(value) } }
        : { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: value } };
  });
}

/** Build a standard OTLP/HTTP JSON `ExportTraceServiceRequest` payload. */
export function encodeOtlpTracePayload(
  spans: readonly RecordedTraceSpan[],
  resource: { serviceName: string; nodeId?: string; serviceVersion?: string },
): Record<string, unknown> {
  const resourceAttrs: Record<string, TraceAttributeValue> = {
    "service.name": resource.serviceName,
    ...(resource.nodeId ? { "scout.node_id": resource.nodeId } : {}),
    ...(resource.serviceVersion ? { "service.version": resource.serviceVersion } : {}),
  };
  return {
    resourceSpans: [
      {
        resource: { attributes: otlpAttributes(resourceAttrs) },
        scopeSpans: [
          {
            scope: { name: "@openscout/runtime" },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: OTLP_SPAN_KIND[span.kind],
              startTimeUnixNano: span.startTimeUnixNano,
              endTimeUnixNano: span.endTimeUnixNano,
              attributes: otlpAttributes(span.attributes),
              status: {
                code: OTLP_STATUS_CODE[span.status.code],
                ...(span.status.message ? { message: span.status.message } : {}),
              },
            })),
          },
        ],
      },
    ],
  };
}

export type OtlpTraceExporterOptions = {
  endpoint: string;
  serviceName?: string;
  nodeId?: string;
  serviceVersion?: string;
  headers?: Record<string, string>;
  maxBatchSize?: number;
  maxQueueSize?: number;
  flushIntervalMs?: number;
  fetchImpl?: typeof fetch;
};

/**
 * Bounded, fail-silent OTLP/HTTP JSON batch exporter compatible with Jaeger
 * all-in-one (`:4318`), Grafana Tempo, and standard OpenTelemetry Collectors.
 */
export class OtlpTraceExporter {
  private readonly url: string;
  private readonly serviceName: string;
  private readonly nodeId: string | undefined;
  private readonly serviceVersion: string | undefined;
  private readonly headers: Record<string, string>;
  private readonly maxBatchSize: number;
  private readonly maxQueueSize: number;
  private readonly flushIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly queue: RecordedTraceSpan[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private unregister: (() => void) | null = null;

  constructor(options: OtlpTraceExporterOptions) {
    this.url = normalizeOtlpTracesUrl(options.endpoint);
    this.serviceName = options.serviceName ?? "openscout-runtime";
    this.nodeId = options.nodeId;
    this.serviceVersion = options.serviceVersion;
    this.headers = { "content-type": "application/json", ...(options.headers ?? {}) };
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? 64);
    this.maxQueueSize = Math.max(this.maxBatchSize, options.maxQueueSize ?? 512);
    this.flushIntervalMs = Math.max(100, options.flushIntervalMs ?? 2_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  start(): void {
    if (this.unregister) return;
    this.unregister = registerTraceSpanSink((span) => { this.enqueue(span); });
    this.timer = setInterval(() => { void this.flush(); }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  enqueue(span: RecordedTraceSpan): void {
    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
    }
    this.queue.push(span);
    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  flush(): Promise<void> {
    if (this.queue.length === 0) return this.flushing;
    const batch = this.queue.splice(0, this.maxBatchSize);
    const payload = encodeOtlpTracePayload(batch, {
      serviceName: this.serviceName,
      ...(this.nodeId ? { nodeId: this.nodeId } : {}),
      ...(this.serviceVersion ? { serviceVersion: this.serviceVersion } : {}),
    });
    this.flushing = this.flushing.then(async () => {
      try {
        const response = await this.fetchImpl(this.url, {
          method: "POST",
          headers: this.headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5_000),
        });
        await response.body?.cancel().catch(() => undefined);
      } catch {
        // Collector unavailability must never disrupt the runtime.
      }
    });
    return this.flushing;
  }

  async shutdown(): Promise<void> {
    this.unregister?.();
    this.unregister = null;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.queue.length > 0) {
      await this.flush();
    }
    await this.flushing;
  }
}

function normalizeOtlpTracesUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  return trimmed.endsWith("/v1/traces") ? trimmed : `${trimmed}/v1/traces`;
}

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  const headers: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key && value) headers[key] = value;
  }
  return headers;
}

/**
 * Enable OTLP/HTTP span export when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or
 * `OTEL_EXPORTER_OTLP_ENDPOINT` is configured. Returns `null` (zero overhead)
 * when tracing export is not enabled.
 */
export function configureOtlpTracingFromEnv(
  env: Record<string, string | undefined> = process.env,
  options: { serviceName?: string; nodeId?: string; serviceVersion?: string; fetchImpl?: typeof fetch } = {},
): OtlpTraceExporter | null {
  const endpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!endpoint) return null;
  const exporter = new OtlpTraceExporter({
    endpoint,
    serviceName: env.OTEL_SERVICE_NAME?.trim() || options.serviceName || "openscout-runtime",
    ...(options.nodeId ? { nodeId: options.nodeId } : {}),
    ...(options.serviceVersion ? { serviceVersion: options.serviceVersion } : {}),
    headers: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  exporter.start();
  return exporter;
}
