import { createHash, randomUUID } from "node:crypto";
import { loadSessionHubConfig, sessionHubEventsHttpUrl } from "../session-hub/config.js";
import { readBoundedJson } from "../session-hub/bounded-json.js";
import { nativeSessionIds, type OtlpObservation } from "./sanitize.js";

const MAX_GROUPS = 128;
const services = new Map<string, "claude" | "codex">([
  ["claude-code", "claude"], ["claude-code-desktop", "claude"],
  ["codex_cli_rs", "codex"], ["codex_exec", "codex"], ["codex", "codex"], ["codex_desktop", "codex"],
] as const);
const claudeTokens = { input_tokens: "input", output_tokens: "output", cache_read_tokens: "cacheRead", cache_creation_tokens: "cacheWrite" };
const codexTokens = { input_token_count: "input", output_token_count: "output", cached_token_count: "cacheRead", cache_write_token_count: "cacheWrite", reasoning_token_count: "reasoning" };

type Summary = {
  sessionId: string;
  harness: "claude" | "codex";
  scope: "session" | "host";
  firstReceivedAt: number; lastReceivedAt: number;
  observations: { logs: number; metrics: number; traces: number };
  errorSpans: number;
  requestLogTokens: Record<string, string>;
  deltaCounters: Record<string, string>;
};

function add(target: Record<string, string>, key: string, value: unknown) {
  if (typeof value === "string" && /^\d{1,20}$/.test(value)) {
    target[key] = (BigInt(target[key] ?? 0) + BigInt(value)).toString();
  }
}

/** Best effort: only the enrolled destination, never the raw observation or a lifecycle claim. */
export function createOtlpHubBridge(env: NodeJS.ProcessEnv, fetchImpl = fetch) {
  if (env.OPENSCOUT_OTLP_HUB_ENABLED !== "1") return undefined;
  const enrollment = loadSessionHubConfig({ env });
  if (!enrollment?.enabled || !enrollment.acceptedItems.includes("session-events") || !env.OPENSCOUT_HUB_TOKEN?.trim()) {
    throw new Error("Hub summaries require Session Hub enrollment, session-events consent and OPENSCOUT_HUB_TOKEN");
  }
  const { hubUrl, spaceId, hostId, consentAcceptedAt } = enrollment;
  const hostKey = createHash("sha256").update(hostId).digest("hex").slice(0, 32);
  const groups = new Map<string, Summary>();
  const stats = { skippedObservations: 0, droppedObservations: 0, acknowledgedSummaries: 0, failedSummaries: 0 };
  let active: Promise<void> | undefined;
  function observe(record: OtlpObservation) {
    const harness = services.get(String(record.resource["service.name"]));
    const ids = nativeSessionIds(record);
    const [id] = ids;
    if (!harness || ids.size > 1 || (id && (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) || id.startsWith("otel-host-")))) {
      stats.skippedObservations++;
      return;
    }
    const route = id ?? `otel-host-${harness}-${hostKey}`;
    const key = harness + ":" + route;
    let summary = groups.get(key);
    if (!summary) {
      if (groups.size >= MAX_GROUPS) { stats.droppedObservations++; return; }
      summary = {
        sessionId: route, harness, scope: id ? "session" : "host", firstReceivedAt: record.receivedAt, lastReceivedAt: record.receivedAt,
        observations: { logs: 0, metrics: 0, traces: 0 }, errorSpans: 0, requestLogTokens: {}, deltaCounters: {},
      };
      groups.set(key, summary);
    }
    summary.observations[record.signal]++;
    summary.lastReceivedAt = record.receivedAt;
    if (record.signal === "traces" && record.data.statusCode === 2) summary.errorSpans++;
    const event = record.attributes["event.name"] ?? record.data.eventName;
    if (record.signal === "logs" && (harness === "claude" ? event === "api_request" || event === "claude_code.api_request" : event === "codex.sse_event")) {
      for (const [key, label] of Object.entries(harness === "claude" ? claudeTokens : codexTokens)) {
        add(summary.requestLogTokens, label, record.attributes[key]);
      }
    }
    // Do not add cumulative exports, gauges, or a second source of token counts.
    const metric = record.data.metricName;
    if (record.signal === "metrics" && record.data.metricKind === "sum" && record.data.aggregationTemporality === 1
      && (harness === "claude" ? metric === "claude_code.session.count" : metric === "codex.api_request" || metric === "codex.tool.call")) {
      add(summary.deltaCounters, String(metric), record.data.asInt ?? (Number.isSafeInteger(record.data.asDouble) ? String(record.data.asDouble) : undefined));
    }
  }
  async function sendWindow() {
    const batch = [...groups.values()];
    groups.clear();
    if (!batch.length) return;
    const current = loadSessionHubConfig({ env });
    const token = env.OPENSCOUT_HUB_TOKEN?.trim();
    if (!token || !current?.enabled || !current.acceptedItems.includes("session-events") || current.hostId !== hostId
      || current.hubUrl !== hubUrl || current.spaceId !== spaceId || current.consentAcceptedAt !== consentAcceptedAt) {
      stats.failedSummaries += batch.length;
      return;
    }
    const signal = AbortSignal.timeout(5_000); // deadline for the entire window, not per session
    async function worker() {
      for (;;) {
        const entry = batch.shift();
        if (!entry) return;
        const { sessionId, ...summary } = entry;
        const eventId = randomUUID();
        try {
          signal.throwIfAborted();
          const response = await fetchImpl(sessionHubEventsHttpUrl(hubUrl, sessionId), {
            method: "POST", redirect: "error", signal,
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({
              meta: { spaceId, host: hostId },
              events: [{ eventId, kind: "session.upsert", ts: summary.lastReceivedAt,
                payload: { harness: summary.harness, telemetry: { schema: "scout.otlp.summary/1", ...summary } } }],
            }),
          });
          const ack = await readBoundedJson(response, 16384);
          if (ack && typeof ack === "object" && "eventIds" in ack && Array.isArray(ack.eventIds) && ack.eventIds.includes(eventId)) stats.acknowledgedSummaries++;
          else stats.failedSummaries++;
        } catch { stats.failedSummaries++; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, batch.length) }, worker));
  }
  return {
    observe,
    flush: () => active ??= sendWindow().finally(() => { active = undefined; }),
    status: () => ({ ...stats, pendingGroups: groups.size }),
  };
}
