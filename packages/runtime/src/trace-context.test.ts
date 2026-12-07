import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildManagedAgentEnvironment } from "./managed-agent-environment.js";
import { createMeshPeerFetch } from "./mesh-peer-client.js";
import { buildSignedNodeCard, loadOrCreateNodeIdentity } from "./node-identity.js";
import {
  OtlpTraceExporter,
  configureOtlpTracingFromEnv,
  currentTraceContext,
  currentTraceparent,
  encodeOtlpTracePayload,
  extractTraceContextFromEnv,
  extractTraceContextFromHeaders,
  formatTraceparent,
  injectTraceHeaders,
  parseTraceparent,
  registerTraceSpanSink,
  traceContextFromAskTrace,
  withTraceContext,
  withTraceSpan,
  type RecordedTraceSpan,
} from "./trace-context.js";

describe("W3C Trace Context parsing, formatting, and propagation", () => {
  test("parses valid W3C traceparent headers and rejects malformed ones", () => {
    const valid = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
    const parsed = parseTraceparent(valid, "vendor=scout");
    expect(parsed).toEqual({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      traceFlags: 1,
      traceState: "vendor=scout",
    });
    expect(formatTraceparent(parsed!)).toBe(valid);

    for (const bad of [
      "",
      "broken",
      `ff-${"a".repeat(32)}-${"b".repeat(16)}-01`,
      `00-${"0".repeat(32)}-${"b".repeat(16)}-01`,
      `00-${"a".repeat(32)}-${"0".repeat(16)}-01`,
      `00-${"A".repeat(32)}-${"b".repeat(16)}-01`,
      `00-${"a".repeat(32)}-${"b".repeat(16)}-01-extra`,
    ]) {
      expect(parseTraceparent(bad)).toBeUndefined();
    }
  });

  test("extracts from HTTP headers and env, converts AskTrace, and injects without clobbering caller headers", () => {
    const incoming = `00-${"1".repeat(32)}-${"2".repeat(16)}-01`;
    const fromHeaders = extractTraceContextFromHeaders({ Traceparent: incoming, TraceState: "k=v" });
    expect(fromHeaders).toEqual({
      traceId: "1".repeat(32),
      spanId: "2".repeat(16),
      traceFlags: 1,
      traceState: "k=v",
    });

    const fromEnv = extractTraceContextFromEnv({ TRACEPARENT: incoming, TRACESTATE: "k=v" });
    expect(fromEnv).toEqual(fromHeaders);

    const fromAsk = traceContextFromAskTrace({
      traceId: "3".repeat(32),
      spanId: "4".repeat(16),
      parentSpanId: "5".repeat(16),
    });
    expect(fromAsk).toMatchObject({ traceId: "3".repeat(32), spanId: "4".repeat(16), parentSpanId: "5".repeat(16), traceFlags: 1 });

    const out = new Headers();
    injectTraceHeaders(out, fromHeaders);
    expect(out.get("traceparent")).toBe(incoming);
    expect(out.get("tracestate")).toBe("k=v");

    const explicit = new Headers({ traceparent: `00-${"9".repeat(32)}-${"8".repeat(16)}-01` });
    injectTraceHeaders(explicit, fromHeaders);
    expect(explicit.get("traceparent")).toBe(`00-${"9".repeat(32)}-${"8".repeat(16)}-01`);
  });

  test("propagates active spans through AsyncLocalStorage, managed agent env, and outbound mesh peer HTTP", async () => {
    const recorded: RecordedTraceSpan[] = [];
    const unsubscribe = registerTraceSpanSink((span) => recorded.push(span));
    const rootHeader = `00-${"c".repeat(32)}-${"d".repeat(16)}-01`;
    const rootParent = parseTraceparent(rootHeader, "scout=mesh")!;

    const identityDir = mkdtempSync(join(tmpdir(), "openscout-trace-test-"));
    try {
      const localIdentity = loadOrCreateNodeIdentity(join(identityDir, "local"));
      const peerIdentity = loadOrCreateNodeIdentity(join(identityDir, "peer"));
      const card = buildSignedNodeCard(peerIdentity, {
        nodeId: "peer-1",
        label: "Peer",
        version: "0.7.3-test",
        capabilities: ["broker"],
        endpoints: [],
      });
      const seenOutboundHeaders: Array<string | null> = [];
      const seenOutboundStates: Array<string | null> = [];
      const peerFetch = createMeshPeerFetch({
        identity: localIdentity,
        fetchImpl: (async (url, init) => {
          const target = String(url);
          if (target.endsWith("/v1/node")) {
            return new Response(JSON.stringify({ id: "peer-1", card }), { status: 200 });
          }
          const headers = new Headers(init?.headers);
          seenOutboundHeaders.push(headers.get("traceparent"));
          seenOutboundStates.push(headers.get("tracestate"));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      });

      let childEnvTraceparent: string | undefined;
      let childEnvTracestate: string | undefined;
      await withTraceSpan({ name: "HTTP POST /v1/deliver", kind: "SERVER", parent: rootParent }, async (serverSpan) => {
        expect(currentTraceContext()?.traceId).toBe("c".repeat(32));
        expect(currentTraceparent()).toBe(serverSpan.traceparent);

        const agentEnv = buildManagedAgentEnvironment({
          agentName: "worker.node.app",
          currentDirectory: "/tmp/app",
          baseEnv: {},
        });
        childEnvTraceparent = agentEnv.TRACEPARENT;
        childEnvTracestate = agentEnv.TRACESTATE;

        const response = await peerFetch("http://peer.local:43110", "/v1/mesh/messages", {
          method: "POST",
          body: JSON.stringify({ hello: true }),
        });
        expect(response.status).toBe(200);
      });

      expect(currentTraceContext()).toBeUndefined();
      expect(childEnvTraceparent).toMatch(new RegExp(`^00-${"c".repeat(32)}-[0-9a-f]{16}-01$`));
      expect(childEnvTracestate).toBe("scout=mesh");

      expect(seenOutboundHeaders).toHaveLength(1);
      const outbound = parseTraceparent(seenOutboundHeaders[0]);
      expect(outbound?.traceId).toBe("c".repeat(32));
      expect(seenOutboundStates[0]).toBe("scout=mesh");

      const clientSpan = recorded.find((span) => span.name === "mesh.http POST /v1/mesh/messages");
      const serverSpan = recorded.find((span) => span.name === "HTTP POST /v1/deliver");
      expect(serverSpan).toMatchObject({
        traceId: "c".repeat(32),
        parentSpanId: "d".repeat(16),
        kind: "SERVER",
        status: { code: "OK" },
      });
      expect(clientSpan).toMatchObject({
        traceId: "c".repeat(32),
        parentSpanId: serverSpan!.spanId,
        kind: "CLIENT",
        status: { code: "OK" },
        attributes: { "http.response.status_code": 200 },
      });
      expect(outbound?.spanId).toBe(clientSpan!.spanId);
    } finally {
      unsubscribe();
      rmSync(identityDir, { recursive: true, force: true });
    }
  });

  test("records ERROR status when a span callback throws", async () => {
    const recorded: RecordedTraceSpan[] = [];
    const unsubscribe = registerTraceSpanSink((span) => recorded.push(span));
    try {
      await expect(withTraceSpan({ name: "failing.op" }, async () => {
        throw new Error("boom");
      })).rejects.toThrow("boom");
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.status).toEqual({ code: "ERROR", message: "boom" });
    } finally {
      unsubscribe();
    }
  });
});

describe("opt-in OTLP/HTTP JSON exporter", () => {
  test("stays completely disabled when no OTLP endpoint env var is set", () => {
    expect(configureOtlpTracingFromEnv({})).toBeNull();
  });

  test("batches and posts standard OTLP/HTTP JSON spans and fails silently on collector errors", async () => {
    const posted: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const exporter = configureOtlpTracingFromEnv(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
        OTEL_SERVICE_NAME: "openscout-test",
        OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=secret-token,x-env=local",
      },
      {
        nodeId: "node-local",
        fetchImpl: (async (url, init) => {
          posted.push({
            url: String(url),
            headers: new Headers(init?.headers),
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          });
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    )!;
    expect(exporter).toBeInstanceOf(OtlpTraceExporter);
    try {
      await withTraceContext(parseTraceparent(`00-${"e".repeat(32)}-${"f".repeat(16)}-01`), async () => {
        await withTraceSpan({ name: "test.span", kind: "INTERNAL", attributes: { count: 3, ok: true } }, async () => undefined);
      });
      await exporter.flush();
      expect(posted).toHaveLength(1);
      expect(posted[0]!.url).toBe("http://127.0.0.1:4318/v1/traces");
      expect(posted[0]!.headers.get("x-api-key")).toBe("secret-token");
      expect(posted[0]!.headers.get("x-env")).toBe("local");

      const resourceSpans = posted[0]!.body.resourceSpans as Array<Record<string, unknown>>;
      expect(resourceSpans).toHaveLength(1);
      const scopeSpans = resourceSpans[0]!.scopeSpans as Array<{ spans: Array<Record<string, unknown>> }>;
      expect(scopeSpans[0]!.spans).toHaveLength(1);
      expect(scopeSpans[0]!.spans[0]).toMatchObject({
        traceId: "e".repeat(32),
        parentSpanId: "f".repeat(16),
        name: "test.span",
        kind: 1,
        status: { code: 1 },
      });
    } finally {
      await exporter.shutdown();
    }

    // Collector outage never throws back to callers.
    const failing = new OtlpTraceExporter({
      endpoint: "http://127.0.0.1:4318/v1/traces",
      fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
    });
    failing.enqueue({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      name: "offline.span",
      kind: "INTERNAL",
      startTimeUnixNano: "1000000",
      endTimeUnixNano: "2000000",
      durationMs: 1,
      status: { code: "OK" },
      attributes: {},
    });
    await expect(failing.shutdown()).resolves.toBeUndefined();

    const encoded = encodeOtlpTracePayload([], { serviceName: "scout" });
    expect(encoded).toHaveProperty("resourceSpans");
  });
});
