import { nativeSessionIds, type OtlpObservation, type OtlpScalar, type OtlpSignal } from "./sanitize.js";

export type OtlpTokenTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  reasoning: number;
  total: number;
};

export type OtlpObservedSessionSummary = {
  id: string;
  nativeSessionId?: string;
  resourceKey: string;
  service: string;
  serviceVersion?: string;
  harness: string;
  pid?: number;
  models: string[];
  startedAt: number;
  updatedAt: number;
  eventCount: number;
  counts: Record<OtlpSignal, number>;
  tokens: OtlpTokenTotals;
  costUsd: number;
  toolCalls: number;
  toolErrors: number;
  errorSpans: number;
};

export type OtlpHarnessAggregate = {
  harness: string;
  services: string[];
  sessionCount: number;
  eventCount: number;
  counts: Record<OtlpSignal, number>;
  tokens: OtlpTokenTotals;
  tokensTotal: number;
  costUsd: number;
  toolCalls: number;
  toolErrors: number;
  lastActivityAt: number | null;
};

export type OtlpStructuredEvent = {
  id: string;
  sessionId: string;
  signal: OtlpSignal;
  timestamp: number;
  receivedAt: number;
  harness: string;
  service: string;
  eventName?: string;
  metricName?: string;
  model?: string;
  toolName?: string;
  errorType?: string;
  isError: boolean;
  durationMs?: number;
  traceId?: string;
  spanId?: string;
  tokens?: Partial<Omit<OtlpTokenTotals, "total">>;
  attributes: Record<string, OtlpScalar>;
  data: Record<string, OtlpScalar>;
};

export type OtlpSessionEventsOptions = {
  limit?: number;
  signals?: readonly OtlpSignal[];
};

const SERVICE_HARNESS_MAP = new Map<string, string>([
  ["claude-code", "claude"],
  ["claude-code-desktop", "claude"],
  ["claude", "claude"],
  ["codex_cli_rs", "codex"],
  ["codex_exec", "codex"],
  ["codex", "codex"],
  ["codex_desktop", "codex"],
  ["opencode", "opencode"],
  ["cursor", "cursor"],
  ["gemini", "gemini"],
  ["antigravity", "antigravity"],
]);

const TOOL_EVENT_NAMES = new Set([
  "tool_result",
  "tool_decision",
  "claude_code.tool_result",
  "claude_code.tool_decision",
  "codex.tool_result",
  "codex.tool_decision",
  "codex.tool_call",
  "gen_ai.tool.call",
]);

export function inferOtlpHarness(serviceName: string | undefined): string {
  const clean = serviceName?.trim().toLowerCase();
  if (!clean) return "unknown";
  const mapped = SERVICE_HARNESS_MAP.get(clean);
  if (mapped) return mapped;
  if (clean.includes("claude")) return "claude";
  if (clean.includes("codex")) return "codex";
  return clean;
}

function asText(value: OtlpScalar | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNonNegativeNumber(value: OtlpScalar | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function asPositiveInt(value: OtlpScalar | undefined): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d{1,15}$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function occurrenceMs(record: OtlpObservation): number {
  const raw = record.data.timeUnixNano ?? record.data.startTimeUnixNano;
  if (typeof raw !== "string" || !/^\d{1,20}$/.test(raw)) return record.receivedAt;
  const ms = BigInt(raw) / 1_000_000n;
  return ms > 0n && ms <= 8_640_000_000_000_000n ? Number(ms) : record.receivedAt;
}

function durationMs(record: OtlpObservation): number | undefined {
  const start = record.data.startTimeUnixNano;
  const end = record.data.endTimeUnixNano;
  if (
    typeof start !== "string"
    || typeof end !== "string"
    || !/^\d{1,20}$/.test(start)
    || !/^\d{1,20}$/.test(end)
  ) {
    return undefined;
  }
  const elapsedNs = BigInt(end) - BigInt(start);
  if (elapsedNs < 0n) return undefined;
  return Number(elapsedNs) / 1_000_000;
}

function emptyTokens(): OtlpTokenTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, reasoning: 0, total: 0 };
}

function addTokens(target: OtlpTokenTotals, delta: Partial<Omit<OtlpTokenTotals, "total">>): void {
  target.input += delta.input ?? 0;
  target.output += delta.output ?? 0;
  target.cacheRead += delta.cacheRead ?? 0;
  target.cacheCreation += delta.cacheCreation ?? 0;
  target.reasoning += delta.reasoning ?? 0;
  target.total = target.input + target.output + target.cacheRead + target.cacheCreation + target.reasoning;
}

function extractRecordTokens(record: OtlpObservation): Partial<Omit<OtlpTokenTotals, "total">> | undefined {
  const attrs = record.attributes;
  const input = asNonNegativeNumber(
    attrs["gen_ai.usage.input_tokens"] ?? attrs.input_tokens ?? attrs.input_token_count,
  );
  const output = asNonNegativeNumber(
    attrs["gen_ai.usage.output_tokens"] ?? attrs.output_tokens ?? attrs.output_token_count,
  );
  const cacheRead = asNonNegativeNumber(
    attrs["gen_ai.usage.cache_read.input_tokens"] ?? attrs.cache_read_tokens ?? attrs.cached_token_count,
  );
  const cacheCreation = asNonNegativeNumber(
    attrs["gen_ai.usage.cache_creation.input_tokens"] ?? attrs.cache_creation_tokens ?? attrs.cache_write_token_count,
  );
  const reasoning = asNonNegativeNumber(
    attrs["gen_ai.usage.reasoning.output_tokens"] ?? attrs.reasoning_token_count,
  );
  if (
    input === undefined
    && output === undefined
    && cacheRead === undefined
    && cacheCreation === undefined
    && reasoning === undefined
  ) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheCreation !== undefined ? { cacheCreation } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

function resolveSessionIdentity(record: OtlpObservation): { id: string; nativeSessionId?: string } {
  const ids = nativeSessionIds(record);
  const nativeSessionId = ids.size === 1 ? [...ids][0] : undefined;
  return {
    id: nativeSessionId ?? `otel:${record.resourceKey.slice(0, 16)}`,
    ...(nativeSessionId ? { nativeSessionId } : {}),
  };
}

function isErrorObservation(record: OtlpObservation): boolean {
  if (record.signal === "traces" && record.data.statusCode === 2) return true;
  if (asText(record.attributes["error.type"])) return true;
  const httpStatus = record.attributes["http.response.status_code"];
  if (typeof httpStatus === "number" && httpStatus >= 400) return true;
  if (record.signal === "logs" && typeof record.data.severityNumber === "number" && record.data.severityNumber >= 17) {
    return true;
  }
  return false;
}

function isToolObservation(record: OtlpObservation, eventName: string | undefined): boolean {
  if (record.signal === "metrics") return false;
  if (asText(record.attributes["gen_ai.tool.name"]) || asText(record.attributes.tool_name)) return true;
  if (eventName && TOOL_EVENT_NAMES.has(eventName)) return true;
  const op = asText(record.attributes["gen_ai.operation.name"]);
  return op === "execute_tool" || op === "tool_call";
}

function metricNumericValue(record: OtlpObservation): number | undefined {
  return asNonNegativeNumber(record.data.asDouble)
    ?? asNonNegativeNumber(record.data.sum)
    ?? asNonNegativeNumber(record.data.asInt);
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function listObservedSessions(observations: readonly OtlpObservation[]): OtlpObservedSessionSummary[] {
  type SessionAccumulator = OtlpObservedSessionSummary & {
    deltaCostUsd: number;
    cumulativeCostByMetric: Map<string, number>;
    logToolCalls: number;
    metricToolCalls: number;
  };

  const sessions = new Map<string, SessionAccumulator>();

  for (const record of observations) {
    const identity = resolveSessionIdentity(record);
    const service = asText(record.resource["service.name"]) ?? "unknown";
    const serviceVersion = asText(record.resource["service.version"]);
    const harness = inferOtlpHarness(service);
    const pid = asPositiveInt(record.resource["process.pid"]);
    const ts = occurrenceMs(record);

    let acc = sessions.get(identity.id);
    if (!acc) {
      acc = {
        id: identity.id,
        ...(identity.nativeSessionId ? { nativeSessionId: identity.nativeSessionId } : {}),
        resourceKey: record.resourceKey,
        service,
        ...(serviceVersion ? { serviceVersion } : {}),
        harness,
        ...(pid ? { pid } : {}),
        models: [],
        startedAt: ts,
        updatedAt: ts,
        eventCount: 0,
        counts: { traces: 0, logs: 0, metrics: 0 },
        tokens: emptyTokens(),
        costUsd: 0,
        toolCalls: 0,
        toolErrors: 0,
        errorSpans: 0,
        deltaCostUsd: 0,
        cumulativeCostByMetric: new Map(),
        logToolCalls: 0,
        metricToolCalls: 0,
      };
      sessions.set(identity.id, acc);
    }

    if (acc.service === "unknown" && service !== "unknown") {
      acc.service = service;
      acc.harness = harness;
    }
    if (!acc.serviceVersion && serviceVersion) acc.serviceVersion = serviceVersion;
    if (!acc.pid && pid) acc.pid = pid;

    acc.eventCount += 1;
    acc.counts[record.signal] += 1;
    acc.startedAt = Math.min(acc.startedAt, ts);
    acc.updatedAt = Math.max(acc.updatedAt, ts);

    const model = asText(record.attributes["gen_ai.response.model"])
      ?? asText(record.attributes["gen_ai.request.model"])
      ?? asText(record.attributes.model);
    if (model && !acc.models.includes(model)) acc.models.push(model);

    const eventName = asText(record.attributes["event.name"]) ?? asText(record.data.eventName);
    const isErr = isErrorObservation(record);

    if (record.signal === "traces" && record.data.statusCode === 2) {
      acc.errorSpans += 1;
    }

    if (record.signal !== "metrics") {
      const tokens = extractRecordTokens(record);
      if (tokens) addTokens(acc.tokens, tokens);

      const isTool = isToolObservation(record, eventName);
      if (isTool) {
        acc.logToolCalls += 1;
        if (isErr) acc.toolErrors += 1;
      } else if (isErr) {
        acc.toolErrors += 1;
      }
    } else {
      const metricName = asText(record.data.metricName)?.toLowerCase() ?? "";
      const value = metricNumericValue(record);
      const isDelta = record.data.aggregationTemporality === 1;

      if (value !== undefined && metricName.includes("cost")) {
        if (isDelta) {
          acc.deltaCostUsd += value;
        } else {
          const prev = acc.cumulativeCostByMetric.get(metricName) ?? 0;
          if (value > prev) acc.cumulativeCostByMetric.set(metricName, value);
        }
      } else if (
        value !== undefined
        && isDelta
        && (metricName === "codex.tool.call" || metricName === "claude_code.tool.call" || metricName.endsWith(".tool.call"))
      ) {
        acc.metricToolCalls += Math.floor(value);
      }
    }
  }

  const out: OtlpObservedSessionSummary[] = [];
  for (const acc of sessions.values()) {
    let cumulativeCost = 0;
    for (const value of acc.cumulativeCostByMetric.values()) cumulativeCost += value;
    acc.costUsd = roundUsd(acc.deltaCostUsd + cumulativeCost);
    acc.toolCalls = acc.logToolCalls > 0 ? acc.logToolCalls : acc.metricToolCalls;
    out.push({
      id: acc.id,
      ...(acc.nativeSessionId ? { nativeSessionId: acc.nativeSessionId } : {}),
      resourceKey: acc.resourceKey,
      service: acc.service,
      ...(acc.serviceVersion ? { serviceVersion: acc.serviceVersion } : {}),
      harness: acc.harness,
      ...(acc.pid ? { pid: acc.pid } : {}),
      models: acc.models,
      startedAt: acc.startedAt,
      updatedAt: acc.updatedAt,
      eventCount: acc.eventCount,
      counts: acc.counts,
      tokens: acc.tokens,
      costUsd: acc.costUsd,
      toolCalls: acc.toolCalls,
      toolErrors: acc.toolErrors,
      errorSpans: acc.errorSpans,
    });
  }

  return out.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

export function aggregateByHarness(observations: readonly OtlpObservation[]): OtlpHarnessAggregate[] {
  const sessions = listObservedSessions(observations);
  const byHarness = new Map<string, OtlpHarnessAggregate>();

  for (const session of sessions) {
    let agg = byHarness.get(session.harness);
    if (!agg) {
      agg = {
        harness: session.harness,
        services: [],
        sessionCount: 0,
        eventCount: 0,
        counts: { traces: 0, logs: 0, metrics: 0 },
        tokens: emptyTokens(),
        tokensTotal: 0,
        costUsd: 0,
        toolCalls: 0,
        toolErrors: 0,
        lastActivityAt: null,
      };
      byHarness.set(session.harness, agg);
    }

    if (!agg.services.includes(session.service)) agg.services.push(session.service);
    agg.sessionCount += 1;
    agg.eventCount += session.eventCount;
    agg.counts.traces += session.counts.traces;
    agg.counts.logs += session.counts.logs;
    agg.counts.metrics += session.counts.metrics;
    addTokens(agg.tokens, session.tokens);
    agg.tokensTotal = agg.tokens.total;
    agg.costUsd = roundUsd(agg.costUsd + session.costUsd);
    agg.toolCalls += session.toolCalls;
    agg.toolErrors += session.toolErrors;
    agg.lastActivityAt = agg.lastActivityAt === null
      ? session.updatedAt
      : Math.max(agg.lastActivityAt, session.updatedAt);
  }

  return [...byHarness.values()].sort(
    (a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.harness.localeCompare(b.harness),
  );
}

export function querySessionEvents(
  observations: readonly OtlpObservation[],
  sessionId: string,
  options: OtlpSessionEventsOptions = {},
): OtlpStructuredEvent[] {
  const target = sessionId.trim();
  if (!target) return [];

  const limit = Number.isFinite(options.limit)
    ? Math.max(1, Math.min(500, Math.floor(options.limit!)))
    : 100;
  const signalFilter = options.signals?.length ? new Set(options.signals) : null;

  const events: OtlpStructuredEvent[] = [];

  for (const record of observations) {
    if (signalFilter && !signalFilter.has(record.signal)) continue;
    const identity = resolveSessionIdentity(record);
    const ids = nativeSessionIds(record);
    const matched = identity.id === target
      || ids.has(target)
      || record.resourceKey === target;
    if (!matched) continue;

    const service = asText(record.resource["service.name"]) ?? "unknown";
    const harness = inferOtlpHarness(service);
    const eventName = asText(record.attributes["event.name"]) ?? asText(record.data.eventName);
    const metricName = asText(record.data.metricName);
    const model = asText(record.attributes["gen_ai.response.model"])
      ?? asText(record.attributes["gen_ai.request.model"])
      ?? asText(record.attributes.model);
    const toolName = asText(record.attributes["gen_ai.tool.name"]) ?? asText(record.attributes.tool_name);
    const errorType = asText(record.attributes["error.type"]);
    const traceId = asText(record.data.traceId);
    const spanId = asText(record.data.spanId);
    const duration = record.signal === "traces" ? durationMs(record) : undefined;
    const tokens = record.signal !== "metrics" ? extractRecordTokens(record) : undefined;

    events.push({
      id: record.id,
      sessionId: identity.id,
      signal: record.signal,
      timestamp: occurrenceMs(record),
      receivedAt: record.receivedAt,
      harness,
      service,
      ...(eventName ? { eventName } : {}),
      ...(metricName ? { metricName } : {}),
      ...(model ? { model } : {}),
      ...(toolName ? { toolName } : {}),
      ...(errorType ? { errorType } : {}),
      isError: isErrorObservation(record),
      ...(duration !== undefined ? { durationMs: duration } : {}),
      ...(traceId ? { traceId } : {}),
      ...(spanId ? { spanId } : {}),
      ...(tokens ? { tokens } : {}),
      attributes: record.attributes,
      data: record.data,
    });
  }

  events.sort((a, b) => a.timestamp - b.timestamp || a.receivedAt - b.receivedAt || a.id.localeCompare(b.id));
  return events.slice(-limit);
}
