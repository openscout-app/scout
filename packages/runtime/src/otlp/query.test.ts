import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveOtlpLimits } from "./config.js";
import { aggregateByHarness, inferOtlpHarness, listObservedSessions, querySessionEvents } from "./query.js";
import { sanitizeOtlpRequest, type OtlpObservation } from "./sanitize.js";
import { OtlpObservationStore } from "./store.js";

const dirs: string[] = [];
const stores: OtlpObservationStore[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-otlp-query-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const intAttr = (key: string, intValue: number) => ({ key, value: { intValue } });

const limits = { maxItems: 4096, maxAttributes: 64, maxStringLength: 256 };

function makeClaudeObservations(sessionId: string, baseMs: number): OtlpObservation[] {
  const resource = {
    attributes: [
      attr("service.name", "claude-code"),
      attr("service.version", "1.0.42"),
      intAttr("process.pid", 4242),
      attr("session.id", sessionId),
    ],
  };
  const logs = sanitizeOtlpRequest("logs", {
    resourceLogs: [{
      resource,
      scopeLogs: [{
        logRecords: [
          {
            timeUnixNano: String(BigInt(baseMs) * 1_000_000n),
            eventName: "claude_code.api_request",
            attributes: [
              attr("session.id", sessionId),
              attr("model", "claude-sonnet-4-6"),
              intAttr("input_tokens", 1200),
              intAttr("output_tokens", 300),
              intAttr("cache_read_tokens", 500),
            ],
          },
          {
            timeUnixNano: String(BigInt(baseMs + 1000) * 1_000_000n),
            eventName: "claude_code.tool_result",
            attributes: [
              attr("session.id", sessionId),
              attr("tool_name", "Bash"),
            ],
          },
          {
            timeUnixNano: String(BigInt(baseMs + 2000) * 1_000_000n),
            eventName: "claude_code.tool_result",
            severityNumber: 17,
            attributes: [
              attr("session.id", sessionId),
              attr("tool_name", "Edit"),
              attr("error.type", "permission_denied"),
            ],
          },
        ],
      }],
    }],
  }, baseMs + 2000, limits).observations;

  const metrics = sanitizeOtlpRequest("metrics", {
    resourceMetrics: [{
      resource,
      scopeMetrics: [{
        metrics: [
          {
            name: "claude_code.cost.usage",
            sum: {
              aggregationTemporality: 2,
              isMonotonic: true,
              dataPoints: [
                { timeUnixNano: String(BigInt(baseMs + 1000) * 1_000_000n), asDouble: 0.04, attributes: [attr("session.id", sessionId)] },
                { timeUnixNano: String(BigInt(baseMs + 2500) * 1_000_000n), asDouble: 0.09, attributes: [attr("session.id", sessionId)] },
              ],
            },
          },
        ],
      }],
    }],
  }, baseMs + 2500, limits).observations;

  return [...logs, ...metrics];
}

function makeCodexObservations(sessionId: string, baseMs: number): OtlpObservation[] {
  const resource = {
    attributes: [
      attr("service.name", "codex_cli_rs"),
      attr("session.id", sessionId),
    ],
  };
  const logs = sanitizeOtlpRequest("logs", {
    resourceLogs: [{
      resource,
      scopeLogs: [{
        logRecords: [
          {
            timeUnixNano: String(BigInt(baseMs) * 1_000_000n),
            eventName: "codex.sse_event",
            attributes: [
              attr("session.id", sessionId),
              attr("gen_ai.response.model", "gpt-5.4"),
              intAttr("input_token_count", 800),
              intAttr("output_token_count", 200),
              intAttr("reasoning_token_count", 150),
            ],
          },
        ],
      }],
    }],
  }, baseMs + 500, limits).observations;

  const traces = sanitizeOtlpRequest("traces", {
    resourceSpans: [{
      resource,
      scopeSpans: [{
        spans: [
          {
            startTimeUnixNano: String(BigInt(baseMs + 600) * 1_000_000n),
            endTimeUnixNano: String(BigInt(baseMs + 900) * 1_000_000n),
            traceId: "0123456789abcdef0123456789abcdef",
            spanId: "0123456789abcdef",
            status: { code: 2 },
            attributes: [
              attr("session.id", sessionId),
              attr("gen_ai.tool.name", "shell"),
            ],
          },
        ],
      }],
    }],
  }, baseMs + 900, limits).observations;

  const metrics = sanitizeOtlpRequest("metrics", {
    resourceMetrics: [{
      resource,
      scopeMetrics: [{
        metrics: [
          {
            name: "codex.cost.usage",
            sum: {
              aggregationTemporality: 1,
              isMonotonic: true,
              dataPoints: [
                { timeUnixNano: String(BigInt(baseMs + 700) * 1_000_000n), asDouble: 0.02, attributes: [attr("session.id", sessionId)] },
                { timeUnixNano: String(BigInt(baseMs + 800) * 1_000_000n), asDouble: 0.03, attributes: [attr("session.id", sessionId)] },
              ],
            },
          },
        ],
      }],
    }],
  }, baseMs + 950, limits).observations;

  return [...logs, ...traces, ...metrics];
}

describe("OTLP query & store aggregation helpers", () => {
  test("infers canonical harnesses from OTLP service names", () => {
    expect(inferOtlpHarness("claude-code")).toBe("claude");
    expect(inferOtlpHarness("claude-code-desktop")).toBe("claude");
    expect(inferOtlpHarness("codex_cli_rs")).toBe("codex");
    expect(inferOtlpHarness("codex_exec")).toBe("codex");
    expect(inferOtlpHarness("opencode")).toBe("opencode");
    expect(inferOtlpHarness(undefined)).toBe("unknown");
  });

  test("lists distinct observed sessions with tokens, cumulative/delta costs, tool calls, and errors", () => {
    const base = 1_750_000_000_000;
    const records = [
      ...makeClaudeObservations("claude-sess-1", base),
      ...makeCodexObservations("codex-sess-1", base + 10_000),
    ];

    const sessions = listObservedSessions(records);
    expect(sessions).toHaveLength(2);
    // Sorted by most recent activity first
    expect(sessions[0]!.id).toBe("codex-sess-1");
    expect(sessions[0]!.harness).toBe("codex");
    expect(sessions[0]!.tokens).toEqual({
      input: 800,
      output: 200,
      cacheRead: 0,
      cacheCreation: 0,
      reasoning: 150,
      total: 1150,
    });
    expect(sessions[0]!.costUsd).toBe(0.05); // delta: 0.02 + 0.03
    expect(sessions[0]!.toolCalls).toBe(1);
    expect(sessions[0]!.toolErrors).toBe(1);
    expect(sessions[0]!.errorSpans).toBe(1);
    expect(sessions[0]!.models).toEqual(["gpt-5.4"]);

    expect(sessions[1]!.id).toBe("claude-sess-1");
    expect(sessions[1]!.harness).toBe("claude");
    expect(sessions[1]!.pid).toBe(4242);
    expect(sessions[1]!.tokens).toEqual({
      input: 1200,
      output: 300,
      cacheRead: 500,
      cacheCreation: 0,
      reasoning: 0,
      total: 2000,
    });
    expect(sessions[1]!.costUsd).toBe(0.09); // cumulative: max(0.04, 0.09)
    expect(sessions[1]!.toolCalls).toBe(2);
    expect(sessions[1]!.toolErrors).toBe(1);
    expect(sessions[1]!.models).toEqual(["claude-sonnet-4-6"]);
  });

  test("aggregates per-harness counts, tokens, cost, and tool metrics", () => {
    const base = 1_750_000_000_000;
    const records = [
      ...makeClaudeObservations("claude-sess-a", base),
      ...makeClaudeObservations("claude-sess-b", base + 5_000),
      ...makeCodexObservations("codex-sess-a", base + 20_000),
    ];

    const aggregates = aggregateByHarness(records);
    expect(aggregates).toHaveLength(2);
    const codex = aggregates.find((a) => a.harness === "codex")!;
    const claude = aggregates.find((a) => a.harness === "claude")!;

    expect(codex.sessionCount).toBe(1);
    expect(codex.tokensTotal).toBe(1150);
    expect(codex.costUsd).toBe(0.05);

    expect(claude.sessionCount).toBe(2);
    expect(claude.tokensTotal).toBe(4000);
    expect(claude.costUsd).toBe(0.18);
    expect(claude.toolCalls).toBe(4);
    expect(claude.toolErrors).toBe(2);
  });

  test("fetches structured OTLP events per session via OtlpObservationStore", () => {
    const now = 1_750_000_050_000;
    const store = new OtlpObservationStore(join(makeDir(), "observations.sqlite"), resolveOtlpLimits(), () => now);
    stores.push(store);

    const base = now - 30_000;
    store.append([
      ...makeClaudeObservations("claude-sess-1", base),
      ...makeCodexObservations("codex-sess-1", base + 5_000),
    ]);

    expect(store.listObservedSessions().map((s) => s.id)).toEqual(["codex-sess-1", "claude-sess-1"]);
    expect(store.aggregateByHarness()).toHaveLength(2);

    const claudeEvents = store.querySessionEvents("claude-sess-1", { limit: 10 });
    expect(claudeEvents).toHaveLength(5);
    expect(claudeEvents[0]!.eventName).toBe("claude_code.api_request");
    expect(claudeEvents[0]!.tokens).toEqual({ input: 1200, output: 300, cacheRead: 500 });
    const editEvent = claudeEvents.find((e) => e.toolName === "Edit");
    expect(editEvent).toBeDefined();
    expect(editEvent!.isError).toBe(true);
    expect(editEvent!.errorType).toBe("permission_denied");

    const codexTracesOnly = querySessionEvents(store.listRecent(), "codex-sess-1", { signals: ["traces"] });
    expect(codexTracesOnly).toHaveLength(1);
    expect(codexTracesOnly[0]!.toolName).toBe("shell");
    expect(codexTracesOnly[0]!.durationMs).toBe(300);
    expect(codexTracesOnly[0]!.isError).toBe(true);
  });
});
