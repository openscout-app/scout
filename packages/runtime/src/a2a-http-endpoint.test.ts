import { afterEach, describe, expect, test } from "bun:test";

import type { A2ASendMessageParams, AgentEndpoint, InvocationRequest } from "@openscout/protocol";
import { a2aAgentCardFromScoutCard, a2aTaskFromFlight } from "@openscout/protocol";

import {
  A2APeerError,
  a2aExecutionUrlForEndpoint,
  invokeA2AHttpEndpoint,
  isA2AHttpEndpoint,
} from "./a2a-http-endpoint";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
});

// Capture the serialized request without contacting any of the advertised URLs.
function captureSends(...errors: number[]) {
  const requests: Array<{ url: string; method: string; params: A2ASendMessageParams }> = [];
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const { id, method, params } = await request.json() as { id: string; method: string; params: A2ASendMessageParams };
    requests.push({ url: request.url, method, params });
    const code = errors.shift();
    return Response.json({
      jsonrpc: "2.0", id,
      ...(code ? { error: { code, message: "rejected" } } : { result: { message: { parts: params.message.parts } } }),
    });
  }) as typeof fetch;
  return requests;
}

function startJsonServer(
  handler: (request: Request) => Response | Promise<Response>,
): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handler,
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

function makeEndpoint(input: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id: "endpoint.a2a.local",
    agentId: "a2a-agent.local",
    nodeId: "node.local",
    harness: "http",
    transport: "http",
    state: "active",
    projectRoot: "/tmp/a2a-agent",
    cwd: "/tmp/a2a-agent",
    metadata: {},
    ...input,
  };
}

function makeInvocation(input: Partial<InvocationRequest> = {}): InvocationRequest {
  return {
    origin: { source: "unknown" },
    id: "inv-a2a",
    requesterId: "operator",
    requesterNodeId: "node.local",
    targetAgentId: "a2a-agent.local",
    action: "consult",
    task: "What is the weather in Montreal?",
    ensureAwake: true,
    stream: false,
    createdAt: 1,
    ...input,
  };
}

describe("A2A HTTP endpoints", () => {
  test("recognizes A2A execution URLs on HTTP endpoints", () => {
    const endpoint = makeEndpoint({
      metadata: {
        supportedInterfaces: [
          {
            protocol: "a2a",
            transport: "http",
            url: "http://127.0.0.1:4111/api/a2a/weather-agent",
          },
        ],
      },
    });

    expect(a2aExecutionUrlForEndpoint(endpoint)).toBe("http://127.0.0.1:4111/api/a2a/weather-agent");
    expect(isA2AHttpEndpoint(endpoint)).toBe(true);
    expect(isA2AHttpEndpoint({ ...endpoint, state: "offline" })).toBe(false);
    expect(isA2AHttpEndpoint({ ...endpoint, transport: "websocket" })).toBe(false);

    const supportedInterfaces = [
      { protocol: "a2a", protocolBinding: "GRPC", url: "https://example.invalid/grpc", protocolVersion: "0.3" },
      { protocolBinding: "JSONRPC", url: "file:///local", protocolVersion: "0.3" },
      { protocolBinding: "JSONRPC", url: "unix:///local", protocolVersion: "0.3" },
    ];
    const metadata = { agentCard: { supportedInterfaces } };
    expect(isA2AHttpEndpoint(makeEndpoint({ metadata }))).toBe(false);
    supportedInterfaces.push({ protocolBinding: "JSONRPC", url: "https://example.invalid/rpc", protocolVersion: "1.0" });
    expect(a2aExecutionUrlForEndpoint(makeEndpoint({ metadata }))).toBe("https://example.invalid/rpc");
    expect(a2aExecutionUrlForEndpoint(makeEndpoint({
      metadata: { ...metadata, a2aExecutionUrl: "https://example.invalid/pinned" },
    }))).toBe("https://example.invalid/pinned");
  });

  test.each([undefined, "0.3"])("posts message/send and extracts task artifact text (version %s)", async version => {
    let requestBody: Record<string, unknown> | null = null;
    const baseUrl = startJsonServer(async (request) => {
      requestBody = await request.json() as Record<string, unknown>;
      return Response.json({
        jsonrpc: "2.0",
        id: requestBody.id,
        result: {
          kind: "task",
          id: "task-123",
          contextId: "ctx-456",
          status: { state: "completed" },
          artifacts: [
            {
              parts: [
                {
                  kind: "text",
                  text: "Montreal is clear and 14.5C.",
                },
                { kind: "file", file: { bytes: "YWJj", mimeType: "text/plain" } },
              ],
            },
          ],
          metadata: {
            provider: "test-a2a",
          },
        },
      });
    });

    const endpoint = makeEndpoint({
      metadata: {
        a2aExecutionUrl: `${baseUrl}/a2a/weather-agent`,
        ...(version ? { a2aAgentCard: { protocolVersion: version } } : {}),
      },
    });
    const result = await invokeA2AHttpEndpoint(endpoint, makeInvocation({
      context: { private: "context" }, conversationId: "private-dm", metadata: { private: "metadata" },
    }), { parts: [{ url: "https://example.invalid/weather", mediaType: "text/plain" }] });

    expect(result.output).toBe("Montreal is clear and 14.5C.");
    expect(result.externalSessionId).toBe("ctx-456");
    expect(result.metadata).toMatchObject({
      a2aExecutionUrl: `${baseUrl}/a2a/weather-agent`,
      a2aTaskId: "task-123",
      a2aContextId: "ctx-456",
      a2aState: "completed",
      a2aEvidence: { raw: 1 },
    });
    expect(JSON.stringify(requestBody)).not.toContain("private");
    expect(JSON.stringify(result)).not.toContain("YWJj");

    expect(requestBody).toMatchObject({
      jsonrpc: "2.0",
      method: "message/send",
      params: {
        message: {
          kind: "message",
          role: "user",
          parts: [
            {
              kind: "text",
              text: "What is the weather in Montreal?",
            },
            { kind: "file", file: { uri: "https://example.invalid/weather", mimeType: "text/plain" } },
          ],
          metadata: {
            scoutInvocationId: "inv-a2a",
            scoutRequesterId: "operator",
            scoutAction: "consult",
          },
        },
      },
    });
  });

  test("uses the strict card's single advertised interface and sends only authorized flat parts", async () => {
    const requests: unknown[] = [];
    const baseUrl = startJsonServer(async request => {
      const body = await request.json() as { id: string };
      requests.push(body);
      const task = a2aTaskFromFlight({
        id: "task-1", invocationId: "inv-1", requesterId: "local", targetAgentId: "private",
        state: "completed", output: "Review complete.",
      }, undefined, {
        wireFormat: "strict", contextId: "ctx-1",
        parts: [
          { url: "https://example.invalid/private-report" },
          { raw: "YWJj", mediaType: "text/plain" },
          { data: { private: "notes" } },
        ],
      });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { task } });
    });
    const url = `${baseUrl}/rpc`;
    const card = a2aAgentCardFromScoutCard({
      id: "review", agentId: "review", definitionId: "review", displayName: "Review", handle: "review",
      projectRoot: "private", currentDirectory: "private", harness: "http", transport: "http",
      createdAt: 1, brokerRegistered: true, returnAddress: { actorId: "review", handle: "review" },
    }, { url, wireFormat: "strict" });
    const endpoint = makeEndpoint({ metadata: { a2aAgentCard: card } });
    expect(a2aExecutionUrlForEndpoint(endpoint)).toBe(url);
    const invocation = makeInvocation({
      task: "Review", messageId: "msg-1", execution: { targetSessionId: "ctx-1" },
      context: { private: "context" }, metadata: { parts: [{ raw: "cHJpdmF0ZQ==" }] }, conversationId: "private",
    });
    const result = await invokeA2AHttpEndpoint(endpoint, invocation, {
      parts: [{ file: { uri: "https://example.invalid/change", mimeType: "text/plain", name: "change" } }],
    });
    expect(requests).toEqual([{
      id: expect.any(String), jsonrpc: "2.0", method: "SendMessage",
      params: { tenant: "review", message: {
        role: "ROLE_USER", messageId: "msg-1", contextId: "ctx-1",
        parts: [
          { text: "Review" },
          { url: "https://example.invalid/change", mediaType: "text/plain", filename: "change" },
        ],
        metadata: { scoutInvocationId: invocation.id },
      } },
    }]);
    expect(result).toEqual({
      output: "Review complete.", externalSessionId: "ctx-1",
      metadata: {
        a2aExecutionUrl: url, a2aTaskId: "task-1", a2aContextId: "ctx-1", a2aState: "TASK_STATE_COMPLETED",
        a2aEvidence: { url: 1, raw: 1, data: 1 },
      },
    });
    await expect(invokeA2AHttpEndpoint(endpoint, invocation, { parts: [{ file: { uri: "file:///private" } }] }))
      .rejects.toThrow("Unsafe");
    await expect(invokeA2AHttpEndpoint({ ...endpoint, state: "offline" }, invocation)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  // A peer that parses like strict ProtoJSON (unknown fields rejected) and answers with a Message.
  // Schema proof over loopback only: this is not a live exchange between two Scout agents.
  test("a strict 1.0 peer accepts the request and its Message reply keeps task, context and text", async () => {
    const only = (value: unknown, fields: string, path: string) => {
      for (const key of Object.keys(value as object)) {
        if (!fields.split(" ").includes(key)) throw new Error(`${path}.${key}`);
      }
    };
    const rejected: string[] = [];
    const url = startJsonServer(async request => {
      const body = await request.json() as { id: string; method: string; params: A2ASendMessageParams };
      try {
        only(body, "jsonrpc id method params", "request");
        if (body.method !== "SendMessage") throw new Error(`method ${body.method}`);
        only(body.params, "tenant message configuration metadata", "params");
        only(body.params.message, "messageId contextId taskId role parts metadata extensions referenceTaskIds", "message");
        if (body.params.message.role !== "ROLE_USER") throw new Error("role");
        body.params.message.parts.forEach((part, index) => {
          only(part, "text raw url data metadata filename mediaType", `parts[${index}]`);
          if (["text", "raw", "url", "data"].filter(arm => arm in part).length !== 1) throw new Error("oneof");
        });
      } catch (error) {
        rejected.push((error as Error).message);
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "invalid params" } });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { message: {
        messageId: "reply-1", taskId: "task-9", contextId: body.params.message.contextId, role: "ROLE_AGENT",
        parts: [
          { text: "Checked.", mediaType: "text/markdown" },
          { url: "https://example.invalid/reviews/task-9/log.txt", mediaType: "text/plain", filename: "log.txt" },
          { url: "file:///private/log" },
        ],
      } } });
    });
    const endpoint = makeEndpoint({ metadata: { a2aExecutionUrl: url, a2aWireStyle: "strict" } });
    const result = await invokeA2AHttpEndpoint(endpoint, makeInvocation({
      task: "Check", execution: { targetSessionId: "ctx-42" }, context: { private: "context" },
    }), { parts: [{ file: { uri: "https://example.invalid/change.diff", name: "change.diff" } }, { data: { n: 1 } }] });
    expect(rejected).toEqual([]);
    expect(result).toEqual({
      output: "Checked.", externalSessionId: "ctx-42",
      metadata: { a2aExecutionUrl: `${url}/`, a2aTaskId: "task-9", a2aContextId: "ctx-42", a2aEvidence: { url: 1 } },
    });
    expect(JSON.stringify(result)).not.toContain("private");
  });

  test("binds an opaque SendMessage tenant to the selected JSON-RPC URL for text and data", async () => {
    const url = "https://example.invalid/rpc?route=2";
    const tenant = "  Case/α:%2F+  ";
    const selected = { url, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant };
    const other = { ...selected, url: "https://example.invalid/rpc?route=1", tenant: "wrong" };
    const card = { supportedInterfaces: [
      { ...selected, protocolBinding: "GRPC", tenant: "wrong binding" }, other, selected,
    ] };
    const data = { data: { checks: 2 }, metadata: { mimeType: "application/a2ui+json" } };
    const requests = captureSends();
    for (const [metadata, expected, includeData] of [
      [{ a2aExecutionUrl: url, a2aAgentCard: card }, tenant, false],
      [{ agentCard: { ...card, url } }, tenant, true],
      [{ a2aUrl: url, a2aAgentCard: { supportedInterfaces: [other] }, supportedInterfaces: [selected] }, tenant, true],
      [{ a2aExecutionUrl: url, a2aWireStyle: "strict", a2aAgentCard: { supportedInterfaces: [other] } }, undefined, false],
    ] as const) {
      const result = await invokeA2AHttpEndpoint(makeEndpoint({ metadata }), makeInvocation({
        task: "Review", metadata: { tenant: "not routing" },
      }), { parts: includeData ? [data] : [] });
      expect(result.output).toBe("Review");
      const sent = requests.at(-1)!;
      expect(sent.url).toBe(url);
      expect(sent.method).toBe("SendMessage");
      expect(sent.params.tenant).toBe(expected);
      expect(sent.params.message.parts).toEqual(includeData ? [{ text: "Review" }, data] : [{ text: "Review" }]);
      expect(sent.params.message).not.toHaveProperty("tenant");
    }
    expect(requests).toHaveLength(4);
  });

  test("never retries a tenant-bound SendMessage without its scope, but preserves explicit legacy", async () => {
    const route = { url: "https://example.invalid/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "team" };
    const metadata = { a2aAgentCard: { supportedInterfaces: [route] } };
    for (const code of [-32601, -32602]) {
      const requests = captureSends(code);
      await expect(invokeA2AHttpEndpoint(makeEndpoint({ metadata }), makeInvocation()))
        .rejects.toThrow(`rejected (${code})`);
      expect(requests.map(r => [r.method, r.params.tenant])).toEqual([["SendMessage", "team"]]);
    }
    const requests = captureSends(-32601);
    const legacy = makeEndpoint({ metadata: { ...metadata, a2aWireStyle: "legacy" } });
    await invokeA2AHttpEndpoint(legacy, makeInvocation());
    expect(requests.map(r => [r.method, r.params.tenant])).toEqual([["message/send", undefined], ["SendMessage", "team"]]);
    expect(requests[0].params.message.messageId).toBe(requests[1].params.message.messageId);
  });

  test("prefers explicit 1.x settings over a card and keeps the selected interface's version", async () => {
    let requestBody: Record<string, unknown> | null = null;
    const baseUrl = startJsonServer(async (request) => {
      requestBody = await request.json() as Record<string, unknown>;
      return Response.json({
        jsonrpc: "2.0",
        id: requestBody.id,
        result: {
          task: {
            id: "task-v1",
            contextId: "ctx-v1",
            status: { state: "TASK_STATE_COMPLETED" },
            artifacts: [
              {
                artifactId: "artifact-v1",
                parts: [{ text: "A2A v1 response." }],
              },
            ],
          },
        },
      });
    });

    const url = `${baseUrl}/a2a/weather-agent`;
    for (const metadata of [
      { a2aExecutionUrl: url, a2aAgentCard: { protocolVersion: "1.0" } },
      { a2aExecutionUrl: url, a2aProtocolVersion: "1.0", agentCard: { protocolVersion: "0.3" } },
      { agentCard: { supportedInterfaces: [
        { protocolBinding: "GRPC", url, protocolVersion: "0.3" },
        { protocolBinding: "JSONRPC", url: "file:///private", protocolVersion: "0.3" },
        { protocolBinding: "JSONRPC", url, protocolVersion: "1.0" },
      ] } },
    ]) {
      const result = await invokeA2AHttpEndpoint(makeEndpoint({ metadata }), makeInvocation());
      expect(result.output).toBe("A2A v1 response.");
      expect(requestBody).toMatchObject({
        method: "SendMessage",
        params: { message: { role: "ROLE_USER", parts: [{ text: "What is the weather in Montreal?" }] } },
      });
    }
  });

  test("falls back to legacy message/send when a v1 endpoint rejects the canonical method", async () => {
    const methods: string[] = [];
    const messages: Array<{ messageId: string; parts: unknown[] }> = [];
    const baseUrl = startJsonServer(async (request) => {
      const body = await request.json() as { id: string; method: string; params: { message: typeof messages[number] } };
      methods.push(String(body.method));
      messages.push(body.params.message);
      if (body.method === "SendMessage") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32601, message: "method not found" },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          kind: "message",
          role: "agent",
          parts: [{ kind: "text", text: "legacy response" }],
        },
      });
    });

    const endpoint = makeEndpoint({
      metadata: {
        a2aExecutionUrl: `${baseUrl}/a2a/weather-agent`,
        a2aProtocolVersion: "1.0",
      },
    });

    const result = await invokeA2AHttpEndpoint(endpoint, makeInvocation(), { parts: [{ raw: "YQ==" }] });

    expect(result.output).toBe("legacy response");
    expect(methods).toEqual(["SendMessage", "message/send"]);
    expect(messages[0].messageId).toBe(messages[1].messageId);
    expect(messages[0].parts[1]).toEqual({ raw: "YQ==" });
    expect(messages[1].parts[1]).toEqual({ kind: "file", file: { bytes: "YQ==" } });
  });

  test("never downgrades an explicitly strict request on method or parameter errors", async () => {
    const methods: string[] = [];
    let code = -32602;
    const url = startJsonServer(async request => {
      const body = await request.json() as { id: string; method: string };
      methods.push(body.method);
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code, message: "rejected" } });
    });
    const endpoint = makeEndpoint({ metadata: { a2aWireStyle: "strict", a2aExecutionUrl: url } });
    await expect(invokeA2AHttpEndpoint(endpoint, makeInvocation())).rejects.toThrow("rejected (-32602)");
    code = -32601;
    await expect(invokeA2AHttpEndpoint(endpoint, makeInvocation())).rejects.toThrow("rejected (-32601)");
    expect(methods).toEqual(["SendMessage", "SendMessage"]);
  });

  test("does not replay authorized evidence to a redirected endpoint", async () => {
    let forwarded = false;
    const other = startJsonServer(() => {
      forwarded = true;
      return Response.json({ result: {} });
    });
    const url = startJsonServer(() => Response.redirect(other, 307));
    const endpoint = makeEndpoint({ metadata: { a2aExecutionUrl: url, a2aWireStyle: "strict" } });
    await expect(invokeA2AHttpEndpoint(endpoint, makeInvocation(), { parts: [{ raw: "YWJj" }] }))
      .rejects.toThrow();
    expect(forwarded).toBe(false);
  });

  test("surfaces the JSON-RPC code and message, not echoed evidence", async () => {
    const baseUrl = startJsonServer(() => Response.json({
      jsonrpc: "2.0",
      id: "rpc-error",
      error: {
        code: -32603,
        message: "tool failed",
        data: { raw: "YWJj", url: "https://example.invalid/private-report" },
      },
    }));
    const endpoint = makeEndpoint({
      metadata: {
        a2aExecutionUrl: `${baseUrl}/a2a/weather-agent`,
      },
    });

    await expect(invokeA2AHttpEndpoint(endpoint, makeInvocation()))
      .rejects
      .toThrow(/^tool failed \(-32603\)$/);
  });

  test("marks a JSON-RPC error as a peer answer and an unreachable peer as a plain error", async () => {
    const baseUrl = startJsonServer(() => Response.json({
      jsonrpc: "2.0",
      id: "rpc-error",
      error: { code: -32603, message: "tool failed" },
    }));
    const answered = await invokeA2AHttpEndpoint(
      makeEndpoint({ metadata: { a2aExecutionUrl: `${baseUrl}/a2a/weather-agent` } }),
      makeInvocation(),
    ).catch((error: unknown) => error);
    expect(answered).toBeInstanceOf(A2APeerError);
    expect((answered as A2APeerError).code).toBe(-32603);

    const closed = startJsonServer(() => new Response("unused"));
    servers.pop()?.stop(true);
    const unreachable = await invokeA2AHttpEndpoint(
      makeEndpoint({ metadata: { a2aExecutionUrl: `${closed}/a2a/weather-agent` } }),
      makeInvocation(),
    ).catch((error: unknown) => error);
    expect(unreachable).toBeInstanceOf(Error);
    expect(unreachable).not.toBeInstanceOf(A2APeerError);
    expect((unreachable as Error).message).toContain("could not be reached");
  });
});
