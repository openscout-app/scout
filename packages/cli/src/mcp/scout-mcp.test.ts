import { required } from "../lib/shared/errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as z from "zod/v4";

import type { AgentBrokerFeedCounts, ScoutOperatorSignal } from "@openscout/protocol";
import { resolveOperatorName } from "@openscout/runtime/config";

import {
  SCOUT_MCP_UI_META_KEY,
  createScoutMcpServer,
  type ScoutMcpAgentCandidate,
} from "./scout-mcp.ts";
import { ASK_ERROR_CODES, type ScoutAskCommand } from "../lib/core/broker/ask-types.ts";
import { DEFAULT_INLINE_ASK_TIMEOUT_SECONDS, MAX_INLINE_ASK_TIMEOUT_SECONDS } from "../lib/core/broker/ask-inline.ts";
import { ScoutFlightWaitError } from "@openscout/runtime/client";
import { ScoutBrokerHttpError } from "@openscout/runtime/client";

const openClients = new Set<Client>();
const openServers = new Set<ReturnType<typeof createScoutMcpServer>>();
const tempPaths = new Set<string>();

afterEach(async () => {
  await Promise.all(
    [...openClients].map(async (client) => {
      await client.close();
      openClients.delete(client);
    }),
  );
  await Promise.all(
    [...openServers].map(async (server) => {
      await server.close();
      openServers.delete(server);
    }),
  );
  for (const path of tempPaths) {
    rmSync(path, { recursive: true, force: true });
  }
  tempPaths.clear();
});

const HOST_HARNESS_SIGNALS_CLEARED: NodeJS.ProcessEnv = Object.fromEntries([
  "HERDR_ENV", "AI_AGENT", "AGENT",
  "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID", "CURSOR_AGENT",
  "CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_REMOTE",
  "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CLAUDE_CODE_REMOTE_SESSION_ID",
].map(key => [key, ""]));

async function connectTestServer(
  dependencies: Parameters<typeof createScoutMcpServer>[0]["dependencies"],
  envOverrides: NodeJS.ProcessEnv = {},
  remotePrincipal = false,
) {
  const server = createScoutMcpServer({
    remotePrincipal,
    defaultCurrentDirectory: "/tmp/openscout-test",
    env: {
      ...process.env,
      // The suite runs as the Codex thread below. Clear the host signals that
      // outrank CODEX_THREAD_ID in detectCodingAgentHost, so running the tests
      // inside Claude Code, Cursor, Antigravity or Herdr gives the same result.
      ...HOST_HARNESS_SIGNALS_CLEARED,
      OPENSCOUT_BROKER_URL: "http://broker.test",
      // An inherited socket outranks the URL, so a Scout session running this
      // suite would write to its live runtime. A managed session also refuses
      // any other local URL.
      OPENSCOUT_BROKER_SOCKET_PATH: "",
      OPENSCOUT_MANAGED_AGENT: "",
      OPENSCOUT_CLIENT_INSTANCE: "",
      CODEX_THREAD_ID: "019ddb1b-test-thread",
      OPENSCOUT_MCP_PROFILE: "full",
      OPENSCOUT_EXPOSE_DEPRECATED_INVOCATIONS_ASK: "1",
      OPENSCOUT_AGENT: "",
      OPENSCOUT_REPLY_CONTEXT: "",
      OPENSCOUT_REPLY_CONTEXT_FILE: "",
      ...envOverrides,
    },
    // Never read the real mesh from a test; a test that needs it passes its own.
    dependencies: {
      loadMeshOverview: async () => {
        throw new Error("mesh overview is not available in this test");
      },
      ...dependencies,
    },
  });
  const client = new Client(
    { name: "openscout-test-client", version: "1.0.0" },
    { capabilities: {} },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  openServers.add(server);
  openClients.add(client);
  return { client, server };
}

describe("createScoutMcpServer", () => {

  test("returns a compact label brief", async () => {
    const { client } = await connectTestServer({
      readLabelBrief: async (label) => ({
        label,
        generatedAt: 1_000,
        lastActivityAt: 900,
        participants: ["operator", "hudson.main"],
        counts: {
          flights: 1,
          activeFlights: 1,
          workItems: 0,
        },
        flightsByState: {
          running: 1,
        },
        activeFlights: [
          {
            id: "flt-1",
            invocationId: "inv-1",
            state: "running",
            requesterId: "operator",
            targetAgentId: "hudson.main",
            summary: "Running tests.",
            output: null,
            error: null,
            labels: [label],
            conversationId: null,
            messageId: null,
            workId: null,
            startedAt: 900,
            completedAt: null,
            lastActivityAt: 900,
          },
        ],
        recentFlights: [],
        workItems: [],
      }),
    });

    const result = await client.callTool({
      name: "label_brief",
      arguments: {
        label: "release:0.2.66",
      },
    });

    const content = result.content as Array<{ text?: string }> | undefined;
    expect(content?.[0]?.text).toContain("Label release:0.2.66");
    expect((result.structuredContent as { found?: boolean; counts?: { activeFlights: number } }).found).toBe(true);
    expect((result.structuredContent as { counts?: { activeFlights: number } }).counts?.activeFlights).toBe(1);
  });

  test("cancels every unfinished task the caller asked for with a label", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const { client } = await connectTestServer({
      resolveSenderId: async () => "lead",
      readLabelCancelTargets: async (label, requesterId) => {
        expect([label, requesterId]).toEqual(["red", "lead"]);
        return [
          { invocationId: "inv-1", flightId: "flt-1", state: "running", targetAgentId: "claude" },
          { invocationId: "inv-2", flightId: "flt-2", state: "queued", targetAgentId: "codex" },
        ];
      },
      scoutAskHandler: async (command) => {
        sent.push(command as Record<string, unknown>);
        return (command as { task?: { ref?: string } }).task?.ref === "inv-2"
          ? { ok: false, state: "failed", ids: {}, error: { code: "task_followup_not_sent", message: "already finished" } }
          : { ok: true, state: "queued", ids: { invocationId: "inv-1" }, workerInterrupted: true };
      },
    });

    const result = await client.callTool({ name: "label_cancel", arguments: { label: "red", because: "Picked blue." } });
    const structured = result.structuredContent as { counts: Record<string, number>; results: Array<{ ok: boolean; error?: string }> };

    expect(sent.map(command => command.task)).toEqual([
      { version: 1, ref: "inv-1", cancel: true },
      { version: 1, ref: "inv-2", cancel: true },
    ]);
    expect(sent.every(command => command.body === "Picked blue." && command.senderId === "lead")).toBe(true);
    expect(new Set(sent.map(command => command.requestId)).size).toBe(2);
    expect(structured.counts).toEqual({ matched: 2, cancelled: 1, failed: 1 });
    expect(structured.results[1]?.error).toBe("already finished");
    expect(result.isError).toBe(true);
  });

  test("returns a normalized label feed", async () => {
    let receivedOptions:
      | { since?: number | null; limit?: number | null }
      | undefined;
    const { client } = await connectTestServer({
      readLabelFeed: async (label, _baseUrl, options) => {
        receivedOptions = options;
        return {
          label,
          generatedAt: 1_000,
          cursor: "work-event:evt-1",
          since: options?.since ?? null,
          counts: {
            events: 1,
            messages: 0,
            invocations: 0,
            flights: 0,
            workEvents: 1,
          },
          events: [
            {
              id: "work-event:evt-1",
              label,
              at: 900,
              kind: "work_event",
              category: "work",
              actorId: "hudson.main",
              targetAgentId: "hudson.main",
              conversationId: "dm.operator.hudson",
              messageId: null,
              invocationId: null,
              flightId: null,
              workId: "work-1",
              state: "working",
              eventKind: "progressed",
              summary: "Tests are still running.",
              labels: [label],
            },
          ],
        };
      },
    });

    const result = await client.callTool({
      name: "label_feed",
      arguments: {
        label: "release:0.2.66",
        since: 500,
        limit: 10,
      },
    });

    expect(receivedOptions).toEqual({
      since: 500,
      limit: 10,
    });
    const content = result.content as Array<{ text?: string }> | undefined;
    expect(content?.[0]?.text).toContain("Label release:0.2.66");
    expect(content?.[0]?.text).toContain("Tests are still running.");
    expect((result.structuredContent as { counts?: { events: number } }).counts?.events).toBe(1);
  });

  test("reads inbox messages through the broker dependency", async () => {
    let receivedInput:
      | {
        participantId?: string;
        inboxOnly?: boolean;
        limit?: number;
        baseUrl?: string;
      }
      | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async (senderId, currentDirectory) =>
        `${senderId ?? "operator"}@${currentDirectory}`,
      loadMessages: async (input) => {
        receivedInput = input;
        return [
          {
            id: "msg-inbox",
            conversationId: "dm.operator.hudson",
            actorId: "hudson.main.mini",
            originNodeId: "local",
            class: "agent",
            body: "latest inbox",
            visibility: "workspace",
            policy: "durable",
            createdAt: 123,
          },
        ];
      },
    });

    const result = await client.callTool({
      name: "message_inbox",
      arguments: {
        currentDirectory: "/tmp/project",
        senderId: "hudson.main.mini",
        limit: 5,
      },
    });

    expect(receivedInput).toMatchObject({
      participantId: "hudson.main.mini@/tmp/project",
      inboxOnly: true,
      limit: 5,
      baseUrl: "http://broker.test",
    });
    const structured = result.structuredContent as {
      senderId: string;
      messages: Array<{ id: string; body: string }>;
    };
    expect(structured.senderId).toBe("hudson.main.mini@/tmp/project");
    expect(structured.messages[0]).toMatchObject({
      id: "msg-inbox",
      body: "latest inbox",
    });
  });

  test("reads channel messages through the broker dependency", async () => {
    let receivedInput:
      | {
        channel?: string;
        limit?: number;
        baseUrl?: string;
      }
      | undefined;
    const { client } = await connectTestServer({
      loadMessages: async (input) => {
        receivedInput = input;
        return [
          {
            id: "msg-channel",
            conversationId: "channel.homepage-polish",
            actorId: "hudsonos.homepage-polish.mini",
            originNodeId: "local",
            class: "agent",
            body: "latest channel",
            visibility: "workspace",
            policy: "durable",
            createdAt: 456,
          },
        ];
      },
    });

    const result = await client.callTool({
      name: "message_channel",
      arguments: {
        channel: "homepage-polish",
        limit: 3,
      },
    });

    expect(receivedInput).toMatchObject({
      channel: "homepage-polish",
      limit: 3,
      baseUrl: "http://broker.test",
    });
    const structured = result.structuredContent as {
      channel: string;
      messages: Array<{ id: string; body: string }>;
    };
    expect(structured.channel).toBe("homepage-polish");
    expect(structured.messages[0]).toMatchObject({
      id: "msg-channel",
      body: "latest channel",
    });
  });

  test("identifies rewritten channels on successful empty reads", async () => {
    const reads: unknown[] = [];
    const { client } = await connectTestServer({
      loadMessages: async input => { reads.push(input); return []; },
    });
    const channel = "work/example-build";
    const result = await client.callTool({ name: "messages_channel", arguments: { channel } });
    const snapshot = await client.callTool({
      name: "scout_rooms_snapshot",
      arguments: { view: "channel", channel, limit: 120, since: 500 },
    });
    expect(reads[1]).toMatchObject({ channel, limit: 120, since: 500 });
    const expected = {
      channel,
      readAs: "work-example-build",
      nameRewritten: true,
      conversationId: expect.any(String),
      messages: [],
    };
    expect(result.structuredContent).toMatchObject(expected);
    expect(snapshot.structuredContent).toMatchObject({ ...expected, view: "channel", ok: true });
  });

  test("reports channel failures without echoing upstream diagnostics", async () => {
    const { client } = await connectTestServer({
      loadMessages: async () => {
        throw new Error("upstream-internal-diagnostic");
      },
    });
    const channel = "homepage-polish";
    const snapshot = await client.callTool({
      name: "scout_rooms_snapshot",
      arguments: { view: "channel", channel },
    });
    expect(snapshot.structuredContent).toMatchObject({
      view: "channel",
      channel,
      ok: false,
      messages: [],
      detail: "Channel history is unavailable. Try again.",
    });
    const result = await client.callTool({ name: "message_channel", arguments: { channel } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify([snapshot, result])).not.toContain("upstream-internal-diagnostic");
  });

  test("validates the protocol broker feed without an invented unblock count through MCP", async () => {
    let receivedInput:
      | {
        agentId: string;
        since?: number | null;
        limit?: number;
        includeAcknowledged?: boolean;
        baseUrl?: string;
      }
      | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async (senderId, currentDirectory) =>
        `${senderId ?? "operator"}@${currentDirectory}`,
      readBrokerFeed: async (input) => {
        receivedInput = input;
        return {
          agentId: input.agentId,
          generatedAt: 1_000,
          since: input.since ?? null,
          limit: input.limit ?? 80,
          cursor: 900,
          status: {
            agentId: input.agentId,
            displayName: "Hudson",
            found: true,
            endpoints: [],
            activeFlightIds: ["flight-1"],
            pendingDeliveryIds: ["delivery-1"],
            errorCount: 1,
            warningCount: 0,
            lastError: "dispatch stalled",
            lastActivityAt: 900,
          },
          counts: {
            items: 1,
            messages: 0,
            statuses: 0,
            invocations: 0,
            flights: 1,
            deliveries: 0,
            deliveryAttempts: 0,
            dispatches: 0,
            errors: 1,
            warnings: 0,
          } satisfies AgentBrokerFeedCounts,
          items: [
            {
              id: "flight:flight-1",
              kind: "flight",
              severity: "error",
              at: 900,
              title: "Flight failed",
              summary: "dispatch stalled",
              agentId: input.agentId,
              targetAgentId: input.agentId,
              invocationId: "inv-1",
              flightId: "flight-1",
              status: "failed",
              source: "snapshot",
            },
          ],
        };
      },
    });

    const tools = await client.listTools();
    const advertised = tools.tools.find((tool) => tool.name === "broker_feed");
    const countsSchema = advertised?.outputSchema?.properties?.counts as
      | { required?: string[] }
      | undefined;
    expect(countsSchema?.required).toContain("errors");
    expect(countsSchema?.required).not.toContain("unblockRequests");

    // This invokes the SDK server's real output-schema validation over transport.
    const result = await client.callTool({
      name: "broker_feed",
      arguments: {
        currentDirectory: "/tmp/project",
        senderId: "hudson.main.mini",
        since: 500,
        limit: 5,
        includeAcknowledged: true,
      },
    });

    expect(result.isError).not.toBe(true);
    expect(receivedInput).toMatchObject({
      agentId: "hudson.main.mini@/tmp/project",
      since: 500,
      limit: 5,
      includeAcknowledged: true,
      baseUrl: "http://broker.test",
    });
    const content = result.content as Array<{ text?: string }> | undefined;
    expect(content?.[0]?.text).toContain("Broker feed for hudson.main.mini@/tmp/project");
    expect(content?.[0]?.text).toContain("dispatch stalled");
    const structured = result.structuredContent as {
      found: boolean;
      counts: { errors: number };
      items: Array<{ kind: string; severity: string; summary: string }>;
    };
    expect(structured.found).toBe(true);
    expect(structured.counts.errors).toBe(1);
    expect(structured.counts).not.toHaveProperty("unblockRequests");
    expect(structured.items[0]).toMatchObject({
      kind: "flight",
      severity: "error",
      summary: "dispatch stalled",
    });
  });

  test("validates the unavailable broker feed without fabricating an unblock count", async () => {
    const { client } = await connectTestServer({
      readBrokerFeed: async () => null,
    });
    const result = await client.callTool({
      name: "broker_feed",
      arguments: { agentId: "agent-unavailable" },
    });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      found: boolean;
      counts: AgentBrokerFeedCounts;
    };
    expect(structured.found).toBe(false);
    expect(structured.counts.items).toBe(0);
    expect(structured.counts).not.toHaveProperty("unblockRequests");
  });

  test("reads tail events through the broker dependency", async () => {
    let receivedInput:
      | {
        limit?: number;
        sources?: string[];
        kinds?: string[];
        query?: string;
        transcripts?: boolean;
        baseUrl?: string;
      }
      | undefined;
    const { client } = await connectTestServer({
      readTailEvents: async (input) => {
        receivedInput = input;
        return {
          generatedAt: 1_000,
          limit: input.limit ?? 80,
          cursor: "codex:s1:2",
          events: [
            {
              id: "codex:s1:2",
              ts: 900,
              source: "codex",
              sessionId: "s1",
              pid: 101,
              parentPid: null,
              project: "openscout",
              cwd: "/tmp/openscout",
              harness: "unattributed",
              kind: "tool-result",
              summary: "bun test passed",
            },
          ],
        };
      },
    });

    const result = await client.callTool({
      name: "tail_events",
      arguments: {
        sources: ["codex"],
        kinds: ["tool-result"],
        query: "test",
        limit: 5,
        transcripts: true,
      },
    });

    expect(receivedInput).toMatchObject({
      limit: 5,
      sources: ["codex"],
      kinds: ["tool-result"],
      query: "test",
      transcripts: true,
      baseUrl: "http://broker.test",
    });
    const content = result.content as Array<{ text?: string }> | undefined;
    expect(content?.[0]?.text).toContain("Tail events");
    expect(content?.[0]?.text).toContain("bun test passed");
    const structured = result.structuredContent as {
      counts?: { events: number; sources: number; sessions: number };
      events?: Array<{ source: string; kind: string; summary: string }>;
    };
    expect(structured.counts).toEqual({
      events: 1,
      sources: 1,
      sessions: 1,
    });
    expect(structured.events?.[0]).toMatchObject({
      source: "codex",
      kind: "tool-result",
      summary: "bun test passed",
    });
  });

  test("reads active Scout reply context from a long-lived context file", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-mcp-reply-context-"));
    tempPaths.add(tempRoot);
    const replyContextPath = join(tempRoot, "active-reply-context.json");
    writeFileSync(replyContextPath, JSON.stringify({
      mode: "broker_reply",
      fromAgentId: "sender.agent",
      toAgentId: "target.agent",
      conversationId: "dm.sender.target",
      messageId: "msg-original",
      replyToMessageId: "msg-original",
      replyPath: "mcp_reply",
      action: "consult",
    }));

    const { client } = await connectTestServer(
      {
        resolveSenderId: async () => "operator",
      },
      {
        OPENSCOUT_REPLY_CONTEXT_FILE: replyContextPath,
      },
    );

    const contextResult = await client.callTool({
      name: "current_reply_context",
      arguments: {},
    });

    expect(contextResult.structuredContent).toMatchObject({
      active: true,
      context: {
        conversationId: "dm.sender.target",
        replyToMessageId: "msg-original",
        replyPath: "mcp_reply",
      },
    });
  });

  test("attaches the current Codex session when CODEX_THREAD_ID is available", async () => {
    let receivedExternalSessionId: string | undefined;
    const { client } = await connectTestServer({
      attachCurrentLocalSession: async (input) => {
        receivedExternalSessionId = input.externalSessionId;
        return {
          ok: true,
          agentId: "codex.current.mini",
          selector: "@codex-current",
          endpointId: "endpoint.codex.current",
          sessionId: "pairing-019ddb1b",
        };
      },
    });

    const result = await client.callTool({
      name: "session_attach_current",
      arguments: {
        currentDirectory: "/worktree/app",
        alias: "@codex-current",
      },
    });

    const structured = result.structuredContent as {
      currentDirectory: string;
      externalSessionId: string;
      transport: string;
      agentId: string;
      selector: string | null;
      endpointId: string;
      sessionId: string;
    };

    expect(receivedExternalSessionId).toBe("019ddb1b-test-thread");
    expect(structured.currentDirectory).toBe("/worktree/app");
    expect(structured.externalSessionId).toBe("019ddb1b-test-thread");
    expect(structured.transport).toBe("codex_app_server");
    expect(structured.agentId).toBe("codex.current.mini");
    expect(structured.selector).toBe("@codex-current");
    expect(structured.endpointId).toBe("endpoint.codex.current");
    expect(structured.sessionId).toBe("pairing-019ddb1b");
  });

  test("attaches the current Antigravity session via explicit conversationId or ANTIGRAVITY_CONVERSATION_ID", async () => {
    const received: Array<{ externalSessionId: string; transport: string }> = [];
    const { client } = await connectTestServer({
      attachCurrentLocalSession: async (input) => {
        received.push({ externalSessionId: input.externalSessionId, transport: input.transport });
        return {
          ok: true,
          agentId: "antigravity.current.mini",
          selector: "@antigravity-openscout",
          endpointId: "endpoint.antigravity.current",
          sessionId: input.externalSessionId,
        };
      },
    }, { CODEX_THREAD_ID: "" });

    const result = await client.callTool({
      name: "session_attach_current",
      arguments: {
        currentDirectory: "/worktree/openscout",
        conversationId: "eb5a4c6a-2860-4984-ab57-eb72939cfb02",
        alias: "@antigravity-openscout",
      },
    });

    const structured = result.structuredContent as {
      externalSessionId: string;
      transport: string;
      harness?: string;
      selector: string | null;
      sessionId: string;
    };

    expect(received).toEqual([{
      externalSessionId: "eb5a4c6a-2860-4984-ab57-eb72939cfb02",
      transport: "antigravity_acp",
    }]);
    expect(structured.externalSessionId).toBe("eb5a4c6a-2860-4984-ab57-eb72939cfb02");
    expect(structured.transport).toBe("antigravity_acp");
    expect(structured.harness).toBe("antigravity");
    expect(structured.selector).toBe("@antigravity-openscout");
    expect(structured.sessionId).toBe("eb5a4c6a-2860-4984-ab57-eb72939cfb02");
  });

  test("surfaces broker-backed search results", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async (_senderId, currentDirectory) =>
        `sender:${currentDirectory}`,
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async ({ query }) => {
        const candidates: ScoutMcpAgentCandidate[] = [
          {
            agentId: "hudson.main",
            label: "@hudson",
            defaultLabel: "@hudson",
            displayName: "Hudson",
            handle: "hudson",
            selector: "hudson",
            defaultSelector: "hudson",
            state: "active",
            registrationKind: "broker",
            routable: true,
            harness: "codex",
            model: "gpt-5.5",
            workspace: "main",
            node: "mini",
            projectRoot: "/tmp/openscout-test",
            transport: "codex_app_server",
          },
        ];
        return candidates.filter(
          (candidate) => !query || candidate.label.includes(query),
        );
      },
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => ({ usedBroker: true }),
      askAgentById: async () => ({ usedBroker: true }),
      updateWorkItem: async () => {
        throw new Error("not used");
      },
      waitForFlight: async () => {
        throw new Error("not used");
      },
    });

    const whoami = await client.callTool({
      name: "whoami",
      arguments: { currentDirectory: "/worktree/app" },
    });
    expect(
      (whoami.structuredContent as { defaultSenderId: string }).defaultSenderId,
    ).toBe("sender:/worktree/app");

    const result = await client.callTool({
      name: "agent_search",
      arguments: { query: "hud" },
    });
    expect(
      (result.structuredContent as { candidates: Array<{ agentId: string }> })
        .candidates,
    ).toHaveLength(1);
    expect(
      (result.structuredContent as { candidates: Array<{ agentId: string }> })
        .candidates[0]?.agentId,
    ).toBe("hudson.main");
  });

  test("feedback_send files a note tagged as the mcp client with its sender", async () => {
    let received: Record<string, unknown> & { reporter?: { agentId?: string; project?: string } } | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "hudson.main",
      submitFeedback: async (feedback) => {
        received = feedback as Record<string, unknown> & { reporter?: { agentId?: string; project?: string } };
        return { id: "report-1", status: "saved", localPath: "/tmp/report-1.json" };
      },
    });

    const result = await client.callTool({
      name: "feedback_send",
      arguments: { note: "  ask swallowed my flags  ", currentDirectory: "/worktree/app", localOnly: true },
    });

    expect(result.structuredContent).toEqual({
      id: "report-1",
      status: "saved",
      localPath: "/tmp/report-1.json",
    });
    expect(received?.message).toBe("ask swallowed my flags");
    expect(received?.client).toBe("mcp");
    expect(received?.diagnostics).toBe(false);
    expect(received?.localOnly).toBe(true);
    expect(received?.reporter?.agentId).toBe("hudson.main");
    expect(received?.reporter?.project).toBe("app");
  });

  test("note-only feedback skips sender lookup and rejects diagnostics or images before submission", async () => {
    let lookups = 0;
    const received: unknown[] = [];
    const { client } = await connectTestServer({
      resolveSenderId: async () => { lookups++; return "private-agent"; },
      submitFeedback: async (feedback) => {
        received.push(feedback);
        return { id: "note-1", status: "uploaded", localPath: "unused" };
      },
    });
    const note = { note: "Tool list returned an empty response", noteOnly: true };
    const response = await client.callTool({ name: "feedback_send", arguments: note });
    expect(response.structuredContent).toMatchObject({ id: "note-1", status: "uploaded" });
    for (const extra of [{ diagnostics: true }, { image: "private.png" }, { images: ["private.png"] }]) {
      const result = await client.callTool({ name: "feedback_send", arguments: { ...note, ...extra } });
      expect(result.isError).toBe(true);
    }
    expect(lookups).toBe(0);
    expect(received).toEqual([{
      message: note.note, noteOnly: true, diagnostics: false, localOnly: false, client: "mcp", version: expect.any(String),
    }]);
  });

  test("feedback_send still files when the sender cannot be resolved", async () => {
    let received: Record<string, unknown> & { reporter?: { agentId?: string; project?: string } } | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => {
        throw new Error("broker unreachable");
      },
      submitFeedback: async (feedback) => {
        received = feedback as Record<string, unknown> & { reporter?: { agentId?: string; project?: string } };
        return { id: "report-2", status: "uploaded", localPath: "/tmp/report-2.json" };
      },
    });

    const result = await client.callTool({
      name: "feedback_send",
      arguments: { note: "broker down again" },
    });

    expect(result.isError).toBeFalsy();
    expect(received?.message).toBe("broker down again");
    expect(received?.reporter?.agentId).toBeUndefined();
  });

  test("feedback_send resolves image and images paths relative to currentDirectory", async () => {
    let received: Record<string, unknown> & { reporter?: { agentId?: string; project?: string } } | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "hudson.main",
      submitFeedback: async (feedback) => {
        received = feedback as Record<string, unknown> & { reporter?: { agentId?: string; project?: string } };
        return { id: "report-3", status: "uploaded", localPath: "/tmp/report-3.json", screenshotCount: 2 };
      },
    });

    const result = await client.callTool({
      name: "feedback_send",
      arguments: {
        note: "channel picker misaligned",
        image: "shots/before.png",
        images: ["/abs/after.png"],
        currentDirectory: "/worktree/app",
      },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      id: "report-3",
      status: "uploaded",
      localPath: "/tmp/report-3.json",
      screenshotCount: 2,
    });
    expect(received?.images).toEqual(["/worktree/app/shots/before.png", "/abs/after.png"]);
  });

  // The output schema must accept every code the ask handler can return, or
  // MCP turns the refusal into an output-validation error.
  for (const code of ASK_ERROR_CODES) {
    test(`ask returns ${code} through MCP without waiting on the original flight`, async () => {
      const message = "Follow-up refused. Retry from the original requester.";
      let waits = 0;
      const { client } = await connectTestServer({
        resolveSenderId: async () => "project-agent",
        scoutAskHandler: async () => ({
          ok: false, state: "failed", ids: { flightId: "flt-parent" }, error: { code, message },
        }),
        waitForFlight: async () => { waits++; throw new Error("must not wait"); },
      });
      const result = await client.callTool({ name: "ask", arguments: {
        ref: "inv-parent", body: "More context", replyMode: "inline",
      } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ ok: false, error: { code, message } });
      expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(message) })]));
      expect(waits).toBe(0);
    });
  }

  test("skill tools call the runtime with the caller session and present its follow link", async () => {
    const calls: string[] = [];
    const broker = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(`${req.method} ${path}`);
      if (path === "/v1/skills") return Response.json({ skills: [{ name: "review", description: "Review a file.",
        source: "personal", directory: "/worker/.scout/skills/review", path: "/worker/.scout/skills/review/SKILL.md" }] });
      const input = await req.json();
      expect(input).toMatchObject({ name: "review", brief: "Review a.ts", target: { project: "~/code", host: "worker" },
        requestId: "review-1", replyToSessionId: "019ddb1b-test-thread", senderId: "operator.main", source: "scout-mcp" });
      expect(input).not.toHaveProperty("body");
      return Response.json({ receipt: { invocationId: "inv-skill", flightId: "flt-skill", workId: "work-skill" },
        followUrl: "http://runtime.test/work/work-skill" });
    } });
    try {
      const { client } = await connectTestServer({
        resolveBrokerUrl: () => broker.url.origin, resolveSenderId: async () => "operator.main",
      }, { OPENSCOUT_MCP_PROFILE: "work", OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://different-client.test" });
      expect((await client.callTool({ name: "skill_list", arguments: {} })).structuredContent)
        .toMatchObject({ skills: [{ name: "review", source: "personal", directory: "/worker/.scout/skills/review", path: "/worker/.scout/skills/review/SKILL.md" }] });
      const result = await client.callTool({ name: "skill_run", arguments: {
        name: "review", brief: "Review a.ts", projectPath: "~/code", on: "worker", requestId: "review-1",
      } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ ok: true, ids: { invocationId: "inv-skill" },
        followUrl: "http://runtime.test/work/work-skill", links: { work: "http://runtime.test/work/work-skill" } });
      expect(calls).toEqual(["GET /v1/skills", "POST /v1/skills/run"]);
    } finally { await broker.stop(true); }
  });

  test("ask wraps the ScoutAskHandler primitive", async () => {
    let receivedAsk: ScoutAskCommand | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      scoutAskHandler: async (input) => {
        receivedAsk = input;
        return {
          ok: true,
          state: "queued",
          ids: {
            targetAgentId: "talkie.main",
            invocationId: "inv-1",
            flightId: "flt-1",
            workId: "work-1",
          },
        };
      },
    }, { OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test" });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "talkie",
        body: "How did you handle auth?",
        harness: "claude",
        placement: "background",
        workspace: "new_worktree",
        session: "new",
      },
    });

    expect(receivedAsk).toMatchObject({
      senderId: "operator.main",
      to: "talkie",
      body: "How did you handle auth?",
      harness: "claude",
      placement: "background",
      executionSource: { harness: "flag" },
      workspace: "new_worktree",
      session: "new",
      replyToSessionId: "019ddb1b-test-thread",
      replyToSessionHarness: "codex",
      replyMode: "notify",
      currentDirectory: "/tmp/openscout-test",
      source: "scout-mcp",
      aliasScope: undefined,
    });
    expect(result.structuredContent).toMatchObject({
      ok: true,
      state: "queued",
      delivery: "none",
      notification: {
        method: "notifications/scout/reply",
        status: "not_scheduled",
      },
      ids: {
        targetAgentId: "talkie.main",
        invocationId: "inv-1",
        flightId: "flt-1",
        workId: "work-1",
      },
      followUrl: "http://scout.test/work/work-1",
      links: {
        follow: "http://scout.test/work/work-1",
        work: "http://scout.test/work/work-1",
        tail: "http://scout.test/follow?view=tail&flightId=flt-1&invocationId=inv-1&workId=work-1&targetAgentId=talkie.main",
      },
    });
    const content = result.content as Array<{ type: string; text: string }> | undefined;
    expect(content?.[0]?.text).toBe(
      "Ask queued to talkie.main; flight flt-1; work work-1. MCP notification was not scheduled; use wait with flightId=flt-1. Follow the task: http://scout.test/work/work-1",
    );
  });

  test("ask resolves a project path without an agent label", async () => {
    let receivedAsk: ScoutAskCommand | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      scoutAskHandler: async (input) => {
        receivedAsk = input;
        return {
          ok: true,
          state: "queued",
          executionResolution: {
            schemaVersion: "openscout.execution-resolution.v1", harness: { drift: "unknown" },
            model: { drift: "unknown" }, reasoningEffort: { drift: "unknown" },
          },
          ids: {
            targetAgentId: "talkie.main", sessionId: "session-1", sessionAlias: "project-worker",
            invocationId: "inv-1",
            flightId: "flt-1",
          },
        };
      },
    });

    // Discovery enables the SDK's strict output-schema validation for the receipt.
    await client.listTools();
    const result = await client.callTool({
      name: "ask",
      arguments: {
        projectPath: "talkie",
        harness: "antigravity-acp",
        runtime: "antigravity/gemini-4-neon/high",
        body: "How did you handle auth?",
      },
    });

    expect(receivedAsk).toMatchObject({
      harness: "antigravity",
      model: "gemini-4-neon",
      reasoningEffort: "high",
      senderId: "operator.main",
      projectPath: "/tmp/openscout-test/talkie",
      body: "How did you handle auth?",
      replyToSessionId: "019ddb1b-test-thread",
      replyToSessionHarness: "codex",
      replyMode: "notify",
      currentDirectory: "/tmp/openscout-test",
      source: "scout-mcp",
    });
    expect(result.structuredContent).toMatchObject({
      ok: true,
      state: "queued",
      ids: {
        targetAgentId: "talkie.main",
        invocationId: "inv-1",
        flightId: "flt-1",
      },
    });
  });

  test("server instructions teach cross-machine asks", async () => {
    const { client } = await connectTestServer({});
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("`on`");
    expect(instructions).toContain("ssh");
    expect(instructions).toContain("`promptFile`");
    expect(instructions).toContain("`work_start`");
    expect(instructions).toContain("`scout work --swarm`");
    expect(instructions).toContain("scout wait <flightId> --timeout 1800");
    expect(instructions).toContain("`session_radar`");
    expect(instructions).toContain("`scout/SKILL.md`");
    expect(instructions).toContain("`scout-swarm/SKILL.md`");
    expect(instructions).toContain("`scout-computer/SKILL.md`");
    const { tools } = await client.listTools();
    const ask = tools.find((tool) => tool.name === "ask");
    expect(ask?.description).toContain("another mesh machine");
    expect(Object.keys(ask?.inputSchema.properties ?? {})).toContain("on");
    expect(tools.some((tool) => tool.name === "work_start")).toBe(true);
  });

  test("host_list returns each machine with its projects and the ask that starts work there", async () => {
    let receivedMachine: string | undefined = "unset";
    const { client } = await connectTestServer({
      loadMeshOverview: async (machine) => {
        receivedMachine = machine;
        return {
          howTo: "Start work on another machine with `scout ask --on`.",
          localBuild: { version: "0.11.2", buildSha: null },
          machines: [
            {
              host: "arts-mini", nodeId: "arts-mini-openscout", nodeName: "arts-mini", local: true,
              reach: "answering",
              activity: { agents: 3, working: 1, liveSessions: 2, runningWork: 1 },
              projects: { total: 1, truncated: false, items: [{ root: "/Users/you/dev/openscout", name: "openscout", agents: 3, liveSessions: 2 }] },
              startWork: "scout ask --on arts-mini --project /Users/you/dev/openscout --harness codex \"<brief>\"",
            },
            {
              host: "archie", nodeId: "archie-openscout", nodeName: "archie", local: false,
              build: { version: "0.10.0", buildSha: null }, drift: "behind",
              reach: "answering",
              activity: { agents: 1, working: 0, liveSessions: 0, runningWork: 0 },
              projects: { total: 1, truncated: false, items: [{ root: "/home/guest/renders/arsenal-x", name: "arsenal-x", agents: 1, liveSessions: 0 }] },
              startWork: "scout ask --on archie --project /home/guest/renders/arsenal-x --harness codex \"<brief>\"",
            },
            { host: "hutch", nodeId: "hutch-openscout", nodeName: "hutch", local: false, reach: "no_answer", error: "no answer in 3s", next: "scout mesh doctor" },
          ],
        };
      },
    });

    const result = await client.callTool({ name: "host_list", arguments: {} });
    expect(receivedMachine).toBeUndefined();
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("arts-mini (this machine): 1 working · 2 live sessions · projects: /Users/you/dev/openscout");
    expect(text).toContain("archie: quiet · projects: /home/guest/renders/arsenal-x");
    expect(text).toContain(" · Scout 0.10.0 is behind this machine's 0.11.2; run `scout update` there");
    expect(text).toContain("hutch: no answer (no answer in 3s) · next: `scout mesh doctor`");
    expect(result.structuredContent).toMatchObject({ machines: [{ host: "arts-mini" }, { host: "archie" }, { host: "hutch", reach: "no_answer" }] });
    expect(result.structuredContent).toMatchObject({
      localBuild: { version: "0.11.2" },
      machines: [{}, { build: { version: "0.10.0" }, drift: "behind" }, {}],
    });
  });

  test("both discovery tools use the MCP broker rather than the process default", async () => {
    const seen: Array<string | undefined> = [];
    const { client } = await connectTestServer({
      searchAgents: async input => { seen.push(input.brokerUrl); return []; },
      resolveAgent: async input => {
        seen.push(input.brokerUrl);
        return { kind: "unresolved", candidate: null, candidates: [] };
      },
    });
    await client.callTool({ name: "agent_search", arguments: {} });
    await client.callTool({ name: "agent_resolve", arguments: { label: "target" } });
    expect(seen).toEqual(["http://broker.test", "http://broker.test"]);
  });

  test("agent_search names the machine when the query is a machine, even with every card offline", async () => {
    const { client } = await connectTestServer({
      searchAgents: async () => [],
      loadMeshOverview: async (machine) => {
        if (machine !== "archie") throw new Error(`Unknown machine: ${machine}`);
        return {
          howTo: "",
          machines: [{
            host: "archie", nodeId: "archie-openscout", nodeName: "archie", local: false,
            reach: "answering",
            activity: { agents: 11, working: 0, liveSessions: 0, runningWork: 0 },
            projects: { total: 1, truncated: false, items: [{ root: "/home/guest/renders/arsenal-x", name: "arsenal-x", agents: 1, liveSessions: 0 }] },
            startWork: "scout ask --on archie --project /home/guest/renders/arsenal-x --harness codex \"<brief>\"",
          }],
        };
      },
    });

    const hit = await client.callTool({ name: "agent_search", arguments: { query: "archie" } });
    expect(hit.structuredContent).toMatchObject({ candidates: [], machine: { host: "archie", reach: "answering" } });

    const miss = await client.callTool({ name: "agent_search", arguments: { query: "talkie" } });
    expect((miss.structuredContent as Record<string, unknown>).machine).toBeUndefined();
  });

  test("ask with on routes to the named machine and keeps the path raw", async () => {
    let receivedAsk: ScoutAskCommand | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      scoutAskHandler: async (input) => {
        receivedAsk = input;
        return {
          ok: true,
          state: "queued",
          ids: { targetAgentId: "x.archie", invocationId: "inv-1", flightId: "flt-1" },
        };
      },
    });

    await client.callTool({
      name: "ask",
      arguments: {
        on: "archie",
        projectPath: "~/renders/arsenal-x",
        harness: "codex",
        body: "Build the arsenal.",
      },
    });

    expect(receivedAsk?.host).toBe("archie");
    expect(receivedAsk?.projectPath).toBe("~/renders/arsenal-x");
    expect(receivedAsk?.harness).toBe("codex");
  });

  test.each([false, true])("ask schedules opt-in notifications (work page unavailable: %s)", async (workPageUnavailable) => {
    let receivedWaitOptions: unknown;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
      scoutAskHandler: async () => ({
        ok: true,
        state: "queued",
        ...(workPageUnavailable ? { workPageUnavailable: true as const } : {}),
        ids: {
          targetAgentId: "talkie.main",
          conversationId: "dm.operator.talkie",
          messageId: "msg-1",
          invocationId: "inv-1",
          flightId: "flight-1",
          workId: "work-1",
        },
      }),
      getFlight: async () => ({
        id: "flight-1",
        invocationId: "inv-1",
        requesterId: "operator.main",
        targetAgentId: "talkie.main",
        state: "running",
        metadata: { collaborationRecordId: "work-1" },
      }),
      waitForFlight: async (_baseUrl, _flightId, options) => {
        receivedWaitOptions = options;
        return {
          id: "flight-1",
          invocationId: "inv-1",
          requesterId: "operator.main",
          targetAgentId: "talkie.main",
          state: "completed",
          output: "talkie replied",
        };
      },
    }, {
      OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1",
      OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
    });

    const notificationPromise = new Promise<{
      params: {
        status: string;
        flightId: string;
        output: string | null;
        targetAgentId: string | null;
      };
    }>((resolve) => {
      client.setNotificationHandler(
        z.object({
          method: z.literal("notifications/scout/reply"),
          params: z
            .object({
              status: z.string(),
              flightId: z.string(),
              output: z.string().nullable(),
              targetAgentId: z.string().nullable(),
            })
            .catchall(z.unknown()),
        }),
        (notification) => resolve(notification),
      );
    });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "talkie",
        body: "Review this.",
        replyMode: "notify",
        timeoutSeconds: 1,
      },
    });

    const workUrl = workPageUnavailable ? null : "http://scout.test/work/work-1";
    expect(result.structuredContent).toMatchObject({
      ...(workPageUnavailable ? { workPageUnavailable: true } : {}),
      followUrl: workUrl ?? "http://scout.test/agents/talkie.main?tab=observe",
      links: { work: workUrl },
      ok: true,
      state: "queued",
      delivery: "mcp_notification",
      notification: {
        method: "notifications/scout/reply",
        status: "scheduled",
      },
      ids: {
        targetAgentId: "talkie.main",
        flightId: "flight-1",
        workId: "work-1",
      },
    });
    if (workPageUnavailable) expect(result.content).toContainEqual(expect.objectContaining({
      text: expect.stringContaining("Work was recorded, but its page is unavailable"),
    }));

    const notification = await notificationPromise;
    expect(notification.params).toMatchObject({ workUrl, links: { work: workUrl } });
    expect(notification.params.status).toBe("completed");
    expect(notification.params.flightId).toBe("flight-1");
    expect(notification.params.output).toBe("talkie replied");
    expect(notification.params.targetAgentId).toBe("talkie.main");
    expect(receivedWaitOptions).toMatchObject({ invocationId: "inv-1", signal: expect.any(AbortSignal) });
  });

  test("ask without replyMode defaults to notify and schedules the reply notification", async () => {
    let receivedAsk: ScoutAskCommand | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
      scoutAskHandler: async (input) => {
        receivedAsk = input;
        return {
          ok: true,
          state: "queued",
          ids: {
            targetAgentId: "talkie.main",
            conversationId: "dm.operator.talkie",
            messageId: "msg-1",
            invocationId: "inv-1",
            flightId: "flight-1",
          },
        };
      },
      getFlight: async () => ({
        id: "flight-1",
        invocationId: "inv-1",
        requesterId: "operator.main",
        targetAgentId: "talkie.main",
        state: "running",
      }),
      waitForFlight: async () => ({
        id: "flight-1",
        invocationId: "inv-1",
        requesterId: "operator.main",
        targetAgentId: "talkie.main",
        state: "completed",
        output: "talkie replied",
      }),
    }, {
      OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1",
    });

    const notificationPromise = new Promise<{ params: { status: string; flightId: string } }>((resolve) => {
      client.setNotificationHandler(
        z.object({
          method: z.literal("notifications/scout/reply"),
          params: z
            .object({ status: z.string(), flightId: z.string() })
            .catchall(z.unknown()),
        }),
        (notification) => resolve(notification),
      );
    });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "talkie",
        body: "Review this.",
      },
    });

    expect(receivedAsk?.replyMode).toBe("notify");
    expect(result.structuredContent).toMatchObject({
      ok: true,
      state: "queued",
      delivery: "mcp_notification",
      notification: {
        method: "notifications/scout/reply",
        status: "scheduled",
      },
      ids: {
        targetAgentId: "talkie.main",
        conversationId: "dm.operator.talkie",
        flightId: "flight-1",
      },
    });

    const notification = await notificationPromise;
    expect(notification.params.status).toBe("completed");
    expect(notification.params.flightId).toBe("flight-1");
  });

  test("ask keeps explicit replyMode none as an ids-only opt-out", async () => {
    let receivedAsk: ScoutAskCommand | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      scoutAskHandler: async (input) => {
        receivedAsk = input;
        return {
          ok: true,
          state: "queued",
          ids: { targetAgentId: "talkie.main", invocationId: "inv-1", flightId: "flight-1" },
        };
      },
    }, {
      OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1",
    });

    const result = await client.callTool({
      name: "ask",
      arguments: { to: "talkie", body: "Review this.", replyMode: "none" },
    });

    expect(receivedAsk?.replyMode).toBe("none");
    expect(result.structuredContent).toMatchObject({ ok: true, delivery: "none" });
  });

  test("ask does not schedule MCP reply notifications by default", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
      scoutAskHandler: async () => ({
        ok: true,
        state: "queued",
        ids: {
          targetAgentId: "talkie.main",
          conversationId: "dm.operator.talkie",
          messageId: "msg-1",
          invocationId: "inv-1",
          flightId: "flight-1",
        },
      }),
      getFlight: async () => {
        throw new Error("flight temporarily unavailable");
      },
      waitForFlight: async () => {
        throw new Error("notify mode should not inline wait");
      },
    });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "talkie",
        body: "Review this.",
        wait: true,
        replyMode: "notify",
      },
    });

    expect(result.structuredContent).toMatchObject({
      ok: true,
      state: "queued",
      delivery: "none",
      notification: {
        method: "notifications/scout/reply",
        status: "not_scheduled",
      },
      ids: {
        targetAgentId: "talkie.main",
        flightId: "flight-1",
      },
    });
  });

  test("ask surfaces a broker preflight failure as preflight_failed", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
      scoutAskHandler: async () => ({
        ok: false,
        state: "failed",
        ids: {},
        error: {
          code: "preflight_failed",
          message: "broker preflight failed: /v1/snapshot read failed (500); the broker is up — the request is safe to retry",
        },
      }),
    });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "talkie",
        body: "Review this.",
      },
    });

    expect(result.structuredContent).toMatchObject({
      ok: false,
      state: "failed",
      error: {
        code: "preflight_failed",
        message: "broker preflight failed: /v1/snapshot read failed (500); the broker is up — the request is safe to retry",
      },
    });
  });

  test("ask reports inline delivery when the caller waits", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
      scoutAskHandler: async () => ({
        ok: true,
        state: "queued",
        ids: {
          targetAgentId: "talkie.main",
          invocationId: "inv-1",
          flightId: "flight-1",
        },
      }),
      waitForFlight: async () => ({
        id: "flight-1",
        invocationId: "inv-1",
        requesterId: "operator.main",
        targetAgentId: "talkie.main",
        state: "completed",
      }),
    });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "talkie",
        body: "Review this.",
        wait: true,
      },
    });

    expect(result.structuredContent).toMatchObject({
      ok: true,
      state: "completed",
      delivery: "inline",
      ids: {
        targetAgentId: "talkie.main",
        flightId: "flight-1",
      },
    });
  });

  test("inline ask without timeoutSeconds enforces the finite default budget and acknowledgement wait", async () => {
    let receivedOptions: { timeoutSeconds?: number; invocationId?: string; waitUntil?: string } | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
      scoutAskHandler: async () => ({
        ok: true,
        state: "queued",
        ids: {
          targetAgentId: "talkie.main",
          invocationId: "inv-default",
          flightId: "flight-default",
          messageId: "msg-default",
          workId: "work-default",
        },
      }),
      waitForFlight: async (_baseUrl, _flightId, options) => {
        receivedOptions = options;
        return {
          id: "flight-default",
          invocationId: "inv-default",
          requesterId: "operator.main",
          targetAgentId: "talkie.main",
          state: "running",
        };
      },
    });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "talkie",
        body: "Check default budget.",
        replyMode: "inline",
      },
    });

    expect(receivedOptions?.timeoutSeconds).toBe(DEFAULT_INLINE_ASK_TIMEOUT_SECONDS);
    expect(receivedOptions?.invocationId).toBe("inv-default");
    expect(receivedOptions?.waitUntil).toBe("completed");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      state: "queued",
      delivery: "inline",
      ids: {
        targetAgentId: "talkie.main",
        invocationId: "inv-default",
        flightId: "flight-default",
        messageId: "msg-default",
        workId: "work-default",
      },
      wait: {
        status: "acknowledged",
        timeoutSeconds: DEFAULT_INLINE_ASK_TIMEOUT_SECONDS,
        flightState: "running",
        taskOpen: true,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }> | undefined)?.[0]?.text ?? "";
    expect(text).toContain("Task remains open");
    expect(text).toContain("wait with flightId=flight-default");
  });

  test("inline ask rejects timeoutSeconds above the bounded MCP maximum", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
    });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "talkie",
        body: "Too long.",
        replyMode: "inline",
        timeoutSeconds: MAX_INLINE_ASK_TIMEOUT_SECONDS + 1,
      },
    });

    expect(result.isError).toBe(true);
  });

  test("inline ask surfaces terminal flight failure without swallowing it or undoing acceptance", async () => {
    for (const throwError of [
      () => new Error("Harness exited: no session"),
      () => new ScoutFlightWaitError({
        kind: "terminal_failure",
        message: "Harness exited: no session",
        flightId: "flight-fail",
        originalFlightId: "flight-fail",
        invocationId: "inv-fail",
        flight: {
          id: "flight-fail",
          invocationId: "inv-fail",
          requesterId: "operator.main",
          targetAgentId: "talkie.main",
          state: "failed",
          error: "Harness exited: no session",
        },
      }),
    ]) {
      const { client } = await connectTestServer({
        resolveSenderId: async () => "operator.main",
        resolveBrokerUrl: () => "http://broker.test",
        scoutAskHandler: async () => ({
          ok: true,
          state: "queued",
          ids: {
            targetAgentId: "talkie.main",
            invocationId: "inv-fail",
            flightId: "flight-fail",
            messageId: "msg-fail",
            workId: "work-fail",
          },
        }),
        getFlight: async () => null,
        waitForFlight: async () => {
          throw throwError();
        },
      });

      const result = await client.callTool({
        name: "ask",
        arguments: {
          to: "talkie",
          body: "Run diagnostics.",
          replyMode: "inline",
        },
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        ok: false,
        state: "failed",
        delivery: "inline",
        ids: {
          targetAgentId: "talkie.main",
          invocationId: "inv-fail",
          flightId: "flight-fail",
          messageId: "msg-fail",
          workId: "work-fail",
        },
        wait: {
          status: "terminal_failure",
          timeoutSeconds: DEFAULT_INLINE_ASK_TIMEOUT_SECONDS,
          flightState: "failed",
          taskOpen: false,
          error: "Harness exited: no session",
        },
        error: {
          code: "flight_failed",
          message: "Harness exited: no session",
          reason: "failed",
        },
      });
      const text = (result.content as Array<{ type: string; text: string }> | undefined)?.[0]?.text ?? "";
      expect(text).toContain("Ask failed after acceptance");
      expect(text).toContain("Harness exited: no session");
      expect(text).not.toContain("Ask was not sent");
    }
  });

  test("inline ask timeout preserves accepted IDs and reports the task remains open", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
      scoutAskHandler: async () => ({
        ok: true,
        state: "queued",
        ids: {
          targetAgentId: "talkie.main",
          invocationId: "inv-timeout",
          flightId: "flight-timeout",
          messageId: "msg-timeout",
          conversationId: "dm.operator.talkie",
          workId: "work-timeout",
        },
      }),
      getFlight: async () => ({
        id: "flight-timeout",
        invocationId: "inv-timeout",
        requesterId: "operator.main",
        targetAgentId: "talkie.main",
        state: "queued",
      }),
      waitForFlight: async () => {
        throw new ScoutFlightWaitError({
          kind: "timeout",
          message: "Timed out waiting for flight flight-timeout.",
          flightId: "flight-timeout",
          originalFlightId: "flight-timeout",
          invocationId: "inv-timeout",
          flight: {
            id: "flight-timeout",
            invocationId: "inv-timeout",
            requesterId: "operator.main",
            targetAgentId: "talkie.main",
            state: "queued",
          },
        });
      },
    });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "talkie",
        body: "Slow start.",
        replyMode: "inline",
        timeoutSeconds: 2,
      },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      ok: true,
      state: "queued",
      delivery: "inline",
      ids: {
        targetAgentId: "talkie.main",
        invocationId: "inv-timeout",
        flightId: "flight-timeout",
        messageId: "msg-timeout",
        conversationId: "dm.operator.talkie",
        workId: "work-timeout",
      },
      wait: {
        status: "timed_out",
        timeoutSeconds: 2,
        flightState: "queued",
        taskOpen: true,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }> | undefined)?.[0]?.text ?? "";
    expect(text).toContain("inline wait timed out after 2s");
    expect(text).toContain("Task remains open");
    expect(text).toContain("flightId=flight-timeout");
  });

  test("inline ask distinguishes wait transport failures without undoing acceptance", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
      scoutAskHandler: async () => ({
        ok: true,
        state: "queued",
        ids: {
          targetAgentId: "talkie.main",
          invocationId: "inv-net",
          flightId: "flight-net",
          messageId: "msg-net",
          workId: "work-net",
        },
      }),
      waitForFlight: async () => {
        throw new ScoutBrokerHttpError(503, "/v1/invocations/inv-net", "broker restarting");
      },
    });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "talkie",
        body: "Wait through 503.",
        replyMode: "inline",
        timeoutSeconds: 5,
      },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      ok: false,
      state: "queued",
      delivery: "inline",
      ids: {
        targetAgentId: "talkie.main",
        invocationId: "inv-net",
        flightId: "flight-net",
        messageId: "msg-net",
        workId: "work-net",
      },
      wait: {
        status: "transport_error",
        timeoutSeconds: 5,
        taskOpen: true,
      },
      error: {
        code: "wait_transport_failed",
        reason: "http_503",
      },
    });
    const text = (result.content as Array<{ type: string; text: string }> | undefined)?.[0]?.text ?? "";
    expect(text).toContain("Ask accepted, but inline wait failed due to transport error");
    expect(text).toContain("Task may still be open");
    expect(text).not.toContain("Ask was not sent");
  });

  test("inline ask and wait follow a peer handoff and report the handed-off flight ID", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
      scoutAskHandler: async () => ({
        ok: true,
        state: "queued",
        ids: {
          targetAgentId: "worker.peer",
          invocationId: "inv-handoff",
          flightId: "flight-local",
          messageId: "msg-handoff",
        },
      }),
      getFlight: async () => null,
      getInvocationLifecycle: async () => null,
      waitForFlight: async (_baseUrl, flightId, options) => {
        if (flightId === "flight-local") {
          const handedOff = {
            id: "flight-home",
            invocationId: "inv-handoff",
            requesterId: "operator.main",
            targetAgentId: "worker.peer",
            state: "running",
          };
          options?.onHandoff?.({
            invocationId: "inv-handoff",
            fromFlightId: "flight-local",
            toFlightId: "flight-home",
            flight: handedOff,
          });
          return handedOff;
        }
        throw new ScoutFlightWaitError({
          kind: "timeout",
          message: "Timed out waiting for flight flight-home.",
          flightId: "flight-home",
          originalFlightId: "flight-local",
          invocationId: "inv-handoff",
          handedOffFromFlightId: "flight-local",
          flight: {
            id: "flight-home",
            invocationId: "inv-handoff",
            requesterId: "operator.main",
            targetAgentId: "worker.peer",
            state: "running",
            summary: "Still running on peer",
          },
        });
      },
    });

    const askResult = await client.callTool({
      name: "ask",
      arguments: {
        to: "worker.peer",
        body: "Handoff check.",
        replyMode: "inline",
      },
    });
    expect(askResult.structuredContent).toMatchObject({
      ok: true,
      state: "queued",
      delivery: "inline",
      ids: {
        invocationId: "inv-handoff",
        flightId: "flight-home",
        messageId: "msg-handoff",
      },
      wait: {
        status: "acknowledged",
        flightState: "running",
        taskOpen: true,
        handedOffFromFlightId: "flight-local",
      },
    });

    const waitResult = await client.callTool({
      name: "wait",
      arguments: {
        flightId: "flight-home",
        timeoutSeconds: 1,
      },
    });
    expect(waitResult.structuredContent).toMatchObject({
      found: true,
      flightId: "flight-home",
      waitStatus: "pending",
      terminal: false,
      flight: { id: "flight-home", invocationId: "inv-handoff", state: "running" },
    });
  });

  test("inline ask waits for completion across a peer handoff and returns the remote reply inline", async () => {
    let observedWaitUntil: string | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://broker.test",
      scoutAskHandler: async () => ({
        ok: true,
        state: "queued",
        ids: {
          targetAgentId: "worker.peer",
          invocationId: "inv-remote-complete",
          flightId: "flight-local",
          messageId: "msg-remote-complete",
        },
      }),
      getFlight: async () => null,
      waitForFlight: async (_baseUrl, _flightId, options) => {
        observedWaitUntil = options?.waitUntil;
        const completed = {
          id: "flight-remote",
          invocationId: "inv-remote-complete",
          requesterId: "operator.main",
          targetAgentId: "worker.peer",
          state: "completed",
          output: "Peer finished the check.",
        };
        options?.onHandoff?.({
          invocationId: "inv-remote-complete",
          fromFlightId: "flight-local",
          toFlightId: "flight-remote",
          flight: completed,
        });
        return completed;
      },
    });

    const result = await client.callTool({
      name: "ask",
      arguments: {
        to: "worker.peer",
        body: "Run remote check.",
        replyMode: "inline",
        timeoutSeconds: 60,
      },
    });

    expect(observedWaitUntil).toBe("completed");
    expect(result.structuredContent).toMatchObject({
      ok: true,
      state: "completed",
      delivery: "inline",
      reply: "Peer finished the check.",
      ids: {
        invocationId: "inv-remote-complete",
        flightId: "flight-remote",
        messageId: "msg-remote-complete",
      },
      wait: {
        status: "completed",
        timeoutSeconds: 60,
        flightState: "completed",
        taskOpen: false,
        handedOffFromFlightId: "flight-local",
      },
    });
    const text = (result.content as Array<{ type: string; text: string }> | undefined)?.[0]?.text ?? "";
    expect(text).toContain("Peer finished the check.");
    expect(text).toContain("Ask completed");
    expect(text).toContain("handed off from flight-local");
  });

  test("creates a reply-ready card from the current sender and directory", async () => {
    let receivedModel: string | undefined;
    let receivedOneTimeUse: boolean | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "scout.main.mini",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      createAgentCard: async ({
        projectPath,
        currentDirectory,
        createdById,
        agentName,
        model,
        oneTimeUse,
      }) => {
        receivedModel = model;
        receivedOneTimeUse = oneTimeUse;
        return {
        id: "scout-codex-reply.main.mini",
        agentId: "scout-codex-reply.main.mini",
        definitionId: agentName ?? "scout-codex-reply",
        displayName: "Scout Codex Reply",
        handle: "scout-codex-reply",
        defaultSelector: "@scout-codex-reply",
        projectRoot: projectPath,
        currentDirectory,
        harness: "codex",
        transport: "codex_app_server",
        createdAt: 123,
        createdById,
        brokerRegistered: true,
        inboxConversationId: "dm.scout-codex-reply.main.mini.scout.main.mini",
        returnAddress: {
          actorId: "scout-codex-reply.main.mini",
          handle: "scout-codex-reply",
          defaultSelector: "@scout-codex-reply",
          conversationId: "dm.scout-codex-reply.main.mini.scout.main.mini",
        },
        };
      },
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => ({ usedBroker: true }),
      askAgentById: async () => ({ usedBroker: true }),
      updateWorkItem: async () => {
        throw new Error("not used");
      },
      waitForFlight: async () => {
        throw new Error("not used");
      },
    });

    const result = await client.callTool({
      name: "card_create",
      arguments: {
        agentName: "scout-codex-reply",
        model: "gpt-5.4-mini",
      },
    });

    const structured = result.structuredContent as {
      senderId: string;
      currentDirectory: string;
      card: {
        agentId: string;
        projectRoot: string;
        createdById?: string;
        inboxConversationId?: string;
        returnAddress: { conversationId?: string };
      };
    };

    expect(structured.senderId).toBe("scout.main.mini");
    expect(structured.currentDirectory).toBe("/tmp/openscout-test");
    expect(structured.card.agentId).toBe("scout-codex-reply.main.mini");
    expect(structured.card.projectRoot).toBe("/tmp/openscout-test");
    expect(structured.card.createdById).toBe("scout.main.mini");
    expect(structured.card.inboxConversationId).toBe(
      "dm.scout-codex-reply.main.mini.scout.main.mini",
    );
    expect(structured.card.returnAddress.conversationId).toBe(
      "dm.scout-codex-reply.main.mini.scout.main.mini",
    );
    expect(receivedModel).toBe("gpt-5.4-mini");
    expect(receivedOneTimeUse).toBe(true);
  });

  test("starts a concrete local agent session for precise routing", async () => {
    let receivedStart:
      | {
          projectPath: string;
          agentName?: string;
          harness?: string;
          model?: string;
          currentDirectory: string;
        }
      | undefined;
    const { client } = await connectTestServer({
      startAgent: async (input) => {
        receivedStart = input;
        return {
          agentId: "openscout.main.claude",
          definitionId: input.agentName ?? "openscout",
          projectName: "openscout",
          projectRoot: input.projectPath,
          sessionId: "session-1",
          startedAt: 123,
          harness: input.harness ?? "claude",
          transport: "claude_stream_json",
          isOnline: true,
          source: "manual",
        };
      },
    });

    const result = await client.callTool({
      name: "agent_start",
      arguments: {
        targetLabel: "@openscout#claude?sonnet",
      },
    });

    const structured = result.structuredContent as {
      requestedLabel: string | null;
      agentName: string | null;
      harness: string | null;
      model: string | null;
      exactTargetAgentId: string;
      nextTargetLabel: string;
      agent: { agentId: string; isOnline: boolean };
    };

    expect(receivedStart).toEqual({
      projectPath: "/tmp/openscout-test",
      agentName: "openscout",
      harness: "claude",
      model: "sonnet",
      currentDirectory: "/tmp/openscout-test",
    });
    expect(structured.requestedLabel).toBe("@openscout#claude?sonnet");
    expect(structured.agentName).toBe("openscout");
    expect(structured.harness).toBe("claude");
    expect(structured.model).toBe("sonnet");
    expect(structured.exactTargetAgentId).toBe("openscout.main.claude");
    expect(structured.nextTargetLabel).toBe("@openscout#claude?sonnet");
    expect(structured.agent.isOnline).toBe(true);
  });

  test("acknowledges explicit ask-by-id flights without a completion wait", async () => {
    let receivedAsk:
      | {
          senderId: string;
          targetAgentId: string;
          replyToSessionId?: string;
          replyMode?: "inline" | "notify" | "none";
          currentDirectory: string;
          source?: string;
        }
      | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => ({ usedBroker: true }),
      askAgentById: async ({
        senderId,
        targetAgentId,
        replyToSessionId,
        replyMode,
        currentDirectory,
        source,
      }) => {
        receivedAsk = {
          senderId,
          targetAgentId,
          replyToSessionId,
          replyMode,
          currentDirectory,
          source,
        };
        return {
          usedBroker: true,
          conversationId: "dm.operator.hudson",
          messageId: "msg-1",
          workItem: {
            id: "work-1",
            title: "Review the auth module",
            summary: "Tracked work",
            state: "working",
            acceptanceState: "pending",
            ownerId: "hudson.main",
            nextMoveOwnerId: "hudson.main",
            conversationId: "dm.operator.hudson",
            priority: "high",
          },
          flight: {
            id: "flight-1",
            invocationId: "inv-1",
            requesterId: "operator",
            targetAgentId: "hudson.main",
            state: "running",
          },
        };
      },
      waitForFlight: async () => {
        throw new Error("invocations_ask should not wait for completion");
      },
      updateWorkItem: async () => {
        throw new Error("not used");
      },
    }, {
      OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
    });

    const result = await client.callTool({
      name: "invocations_ask",
      arguments: {
        body: "Review the auth module",
        targetAgentId: "hudson.main",
        replyToSessionId: "codex-thread-explicit",
        awaitReply: true,
      },
    });

    const structured = result.structuredContent as {
      awaited: boolean;
      waitStatus: string;
      output: string | null;
      flight: { state: string } | null;
      flightId: string | null;
      targetAgentId: string | null;
      replyToSessionId: string | null;
      workId: string | null;
      workUrl: string | null;
      followUrl: string | null;
      links: { work: string | null; follow: string | null; tail: string | null; observe: string | null };
    };

    expect(receivedAsk).toMatchObject({
      senderId: "operator",
      targetAgentId: "hudson.main",
      replyToSessionId: "codex-thread-explicit",
      replyMode: "inline",
      currentDirectory: "/tmp/openscout-test",
      source: "scout-mcp",
    });
    expect(structured.awaited).toBe(true);
    expect(structured.waitStatus).toBe("acknowledged");
    expect(structured.output).toBe(null);
    expect(structured.flight?.state).toBe("running");
    expect(structured.flightId).toBe("flight-1");
    expect(structured.targetAgentId).toBe("hudson.main");
    expect(structured.replyToSessionId).toBe("codex-thread-explicit");
    expect(structured.workId).toBe("work-1");
    expect(structured.workUrl).toBe("http://scout.test/work/work-1");
    expect(structured.followUrl).toBe(structured.workUrl);
    expect(structured.links.follow).toBe(structured.workUrl);
    expect(structured.links.work).toBe(structured.workUrl);
    expect(structured.links.tail).toContain("/follow?view=tail");
    expect(structured.links.observe).toContain("/agents/hudson.main?tab=observe");
    const content = result.content as Array<{ type: string; text: string }> | undefined;
    expect(content?.[0]?.text).toContain("Ask acknowledged running; use wait with flightId=flight-1.");
    expect(content?.[0]?.text).toContain("Follow the task: http://scout.test/work/work-1");
    expect(content?.[0]?.text).not.toContain("Scout tail:");
  });

  test("continues a specific target session without asking for a new one", async () => {
    let receivedAsk:
      | {
          targetSessionId: string;
          replyToSessionId?: string;
          replyMode?: "inline" | "notify" | "none";
          currentDirectory: string;
        }
      | undefined;
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => ({ usedBroker: true }),
      askAgentById: async () => {
        throw new Error("session target should not use askAgentById");
      },
      askSessionById: async ({
        targetSessionId,
        replyToSessionId,
        replyMode,
        currentDirectory,
      }) => {
        receivedAsk = { targetSessionId, replyToSessionId, replyMode, currentDirectory };
        return {
          usedBroker: true,
          conversationId: "dm.operator.hudson",
          messageId: "msg-1",
          flight: {
            id: "flight-1",
            invocationId: "inv-1",
            requesterId: "operator",
            targetAgentId: "hudson.main",
            state: "running",
          },
        };
      },
      waitForFlight: async () => {
        throw new Error("not used");
      },
      updateWorkItem: async () => {
        throw new Error("not used");
      },
    }, {
      OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
    });

    const result = await client.callTool({
      name: "invocations_ask",
      arguments: {
        body: "Keep going in this session.",
        targetSessionId: "codex-thread-target",
        replyMode: "none",
      },
    });

    const structured = result.structuredContent as {
      targetAgentId: string | null;
      targetSessionId: string | null;
      ids: { sessionId: string | null };
      followUrl: string | null;
    };

    expect(receivedAsk).toMatchObject({
      targetSessionId: "codex-thread-target",
      replyToSessionId: "019ddb1b-test-thread",
      replyMode: "none",
      currentDirectory: "/tmp/openscout-test",
    });
    expect(structured.targetAgentId).toBe("hudson.main");
    expect(structured.targetSessionId).toBe("codex-thread-target");
    expect(structured.ids.sessionId).toBe("codex-thread-target");
    expect(structured.followUrl).toBe(
      "http://scout.test/agents/hudson.main/sessions/codex-thread-target",
    );
  });

  test("schedules MCP reply notifications for opt-in notify-mode asks", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => ({ usedBroker: true }),
      askAgentById: async () => ({
        usedBroker: true,
        conversationId: "dm.operator.hudson",
        messageId: "msg-1",
        flight: {
          id: "flight-1",
          invocationId: "inv-1",
          requesterId: "operator",
          targetAgentId: "hudson.main",
          state: "running",
        },
      }),
      waitForFlight: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          id: "flight-1",
          invocationId: "inv-1",
          requesterId: "operator",
          targetAgentId: "hudson.main",
          state: "completed",
          output: "hudson replied",
        };
      },
      updateWorkItem: async () => {
        throw new Error("not used");
      },
    }, {
      OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1",
      OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
    });

    const notificationPromise = new Promise<{
      params: {
        status: string;
        flightId: string;
        output: string | null;
        senderId: string;
        targetAgentId: string | null;
        followUrl: string | null;
        links?: {
          follow: string | null;
          observe: string | null;
          tail: string | null;
        };
      };
    }>((resolve) => {
      client.setNotificationHandler(
        z.object({
          method: z.literal("notifications/scout/reply"),
          params: z
            .object({
              status: z.string(),
              flightId: z.string(),
              output: z.string().nullable(),
              senderId: z.string(),
              targetAgentId: z.string().nullable(),
              followUrl: z.string().nullable(),
              links: z
                .object({
                  follow: z.string().nullable(),
                  observe: z.string().nullable(),
                  tail: z.string().nullable(),
                })
                .optional(),
            })
            .catchall(z.unknown()),
        }),
        (notification) => resolve(notification),
      );
    });

    const result = await client.callTool({
      name: "invocations_ask",
      arguments: {
        body: "Review the auth module",
        targetAgentId: "hudson.main",
        replyMode: "notify",
      },
    });

    const structured = result.structuredContent as {
      awaited: boolean;
      replyMode: string;
      delivery: string;
      notification: { method: string; status: string } | null;
      output: string | null;
      flight: { state: string } | null;
    };

    expect(structured.awaited).toBe(false);
    expect(structured.replyMode).toBe("notify");
    expect(structured.delivery).toBe("mcp_notification");
    expect(structured.notification).toEqual({
      method: "notifications/scout/reply",
      status: "scheduled",
    });
    expect(structured.output).toBeNull();
    expect(structured.flight?.state).toBe("running");

    const notification = await notificationPromise;
    expect(notification.params.status).toBe("completed");
    expect(notification.params.flightId).toBe("flight-1");
    expect(notification.params.output).toBe("hudson replied");
    expect(notification.params.senderId).toBe("operator");
    expect(notification.params.targetAgentId).toBe("hudson.main");
    const observeUrl = "http://scout.test/agents/hudson.main?tab=observe";
    const tailUrl =
      "http://scout.test/follow?view=tail&flightId=flight-1&invocationId=inv-1&conversationId=dm.operator.hudson&targetAgentId=hudson.main";
    expect(notification.params.followUrl).toBe(observeUrl);
    expect(notification.params.links?.follow).toBe(notification.params.followUrl);
    expect(notification.params.links?.observe).toBe(observeUrl);
    expect(notification.params.links?.tail).toBe(tailUrl);
  });

  test("inline ask by exact target returns follow-up guidance when the caller wait elapses", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => ({ usedBroker: true }),
      askAgentById: async () => ({
        usedBroker: true,
        conversationId: "dm.operator.hudson",
        messageId: "msg-1",
        flight: {
          id: "flight-1",
          invocationId: "inv-1",
          requesterId: "operator",
          targetAgentId: "hudson.main",
          state: "running",
        },
      }),
      getFlight: async () => ({
        id: "flight-1",
        invocationId: "inv-1",
        requesterId: "operator",
        targetAgentId: "hudson.main",
        state: "running",
        summary: "Still working",
      }),
      waitForFlight: async () => {
        throw new Error("Timed out waiting for flight flight-1.");
      },
      updateWorkItem: async () => {
        throw new Error("not used");
      },
    }, {
      OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
    });

    const result = await client.callTool({
      name: "invocations_ask",
      arguments: {
        body: "Review the auth module",
        targetAgentId: "hudson.main",
        replyMode: "inline",
        timeoutSeconds: 1,
      },
    });

    const structured = result.structuredContent as {
      awaited: boolean;
      waitStatus: string;
      output: string | null;
      flight: { state: string } | null;
      followUrl: string | null;
    };

    expect(structured.awaited).toBe(true);
    expect(structured.waitStatus).toBe("acknowledged");
    expect(structured.output).toBe(null);
    expect(structured.flight?.state).toBe("running");
    const observeUrl = "http://scout.test/agents/hudson.main?tab=observe";
    const tailUrl =
      "http://scout.test/follow?view=tail&flightId=flight-1&invocationId=inv-1&conversationId=dm.operator.hudson&targetAgentId=hudson.main";
    expect(structured.followUrl).toBe(observeUrl);
    const content = result.content as Array<{ type: string; text: string }> | undefined;
    expect(content?.[0]?.text).toBe(
      `Ask acknowledged running; use wait with flightId=flight-1. Observe agent: ${observeUrl} Scout tail: ${tailUrl}`,
    );
  });

  test("inline ask by target label returns follow-up guidance when the caller wait elapses", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askAgentById: async () => ({ usedBroker: true }),
      askQuestion: async () => ({
        usedBroker: true,
        conversationId: "dm.operator.hudson",
        messageId: "msg-1",
        flight: {
          id: "flight-1",
          invocationId: "inv-1",
          requesterId: "operator",
          targetAgentId: "hudson.main",
          state: "running",
        },
      }),
      getFlight: async () => ({
        id: "flight-1",
        invocationId: "inv-1",
        requesterId: "operator",
        targetAgentId: "hudson.main",
        state: "running",
        summary: "Still working",
      }),
      waitForFlight: async () => {
        throw new Error("Timed out waiting for flight flight-1.");
      },
      updateWorkItem: async () => {
        throw new Error("not used");
      },
    }, {
      OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
    });

    const result = await client.callTool({
      name: "invocations_ask",
      arguments: {
        body: "Review the auth module",
        targetLabel: "@hudson",
        replyMode: "inline",
        timeoutSeconds: 1,
      },
    });

    const structured = result.structuredContent as {
      targetAgentId: string | null;
      targetLabel: string | null;
      waitStatus: string;
      followUrl: string | null;
    };

    expect(structured.targetAgentId).toBe("hudson.main");
    expect(structured.targetLabel).toBe("@hudson");
    expect(structured.waitStatus).toBe("acknowledged");
    const observeUrl = "http://scout.test/agents/hudson.main?tab=observe";
    const tailUrl =
      "http://scout.test/follow?view=tail&flightId=flight-1&invocationId=inv-1&conversationId=dm.operator.hudson&targetAgentId=hudson.main";
    expect(structured.followUrl).toBe(observeUrl);
    const content = result.content as Array<{ type: string; text: string }> | undefined;
    expect(content?.[0]?.text).toBe(
      `Ask acknowledged running; use wait with flightId=flight-1. Observe agent: ${observeUrl} Scout tail: ${tailUrl}`,
    );
  });

  test("fetches a previously-created ask flight without waiting and shares its work ticket", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => ({ usedBroker: true }),
      askAgentById: async () => ({ usedBroker: true }),
      getFlight: async () => ({
        id: "flight-1",
        invocationId: "inv-1",
        requesterId: "operator",
        targetAgentId: "hudson.main",
        state: "running",
        summary: "Reviewing auth module",
        output: "Reviewing auth module",
        metadata: { collaborationRecordId: "work-1" },
      }),
      getInvocationLifecycle: async (_baseUrl, invocationId) => ({
        invocationId,
        flightId: "flight-1",
        state: "running",
        targetAgentId: "hudson.main",
      }),
      waitForFlight: async () => {
        throw new Error("flight_get should not wait");
      },
      updateWorkItem: async () => {
        throw new Error("not used");
      },
    }, {
      OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
    });

    const result = await client.callTool({
      name: "flight_get",
      arguments: {
        flightId: "flight-1",
      },
    });

    const structured = result.structuredContent as {
      found: boolean;
      terminal: boolean;
      waitStatus: string;
      output: string | null;
      flight: { state: string } | null;
      lifecycle: { state?: string; targetAgentId?: string } | null;
      links: {
        follow: string | null;
        observe: string | null;
        tail: string | null;
      };
    };

    expect(structured.found).toBe(true);
    expect(structured.terminal).toBe(false);
    expect(structured.waitStatus).toBe("not_requested");
    expect(structured.output).toBe("Reviewing auth module");
    expect(structured.flight?.state).toBe("running");
    // The reply text is carried once, at the top level.
    expect(structured.flight).not.toHaveProperty("output");
    expect(structured.lifecycle?.state).toBe("running");
    const observeUrl = "http://scout.test/agents/hudson.main?tab=observe";
    const tailUrl =
      "http://scout.test/follow?view=tail&flightId=flight-1&invocationId=inv-1&workId=work-1&targetAgentId=hudson.main";
    expect(structured.links.follow).toBe("http://scout.test/work/work-1");
    expect(structured.links.observe).toBe(observeUrl);
    expect(structured.links.tail).toBe(tailUrl);
    const content = result.content as Array<{ type: string; text: string }> | undefined;
    expect(content?.[0]?.text).toContain("Flight flight-1 is running.");
    expect(content?.[0]?.text).toContain("Follow the task: http://scout.test/work/work-1");
  });

  test("keeps flight.output in a lookup when it is not the top-level output", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => ({ usedBroker: true }),
      askAgentById: async () => ({ usedBroker: true }),
      getFlight: async () => ({
        id: "flight-1",
        invocationId: "inv-1",
        requesterId: "operator",
        targetAgentId: "hudson.main",
        state: "running",
        summary: "Reviewing auth module",
        output: "",
        metadata: { collaborationRecordId: "work-1" },
      }),
      getInvocationLifecycle: async (_baseUrl, invocationId) => ({
        invocationId,
        flightId: "flight-1",
        state: "running",
        targetAgentId: "hudson.main",
      }),
      waitForFlight: async () => {
        throw new Error("flight_get should not wait");
      },
      updateWorkItem: async () => {
        throw new Error("not used");
      },
    }, {
      OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
    });

    const result = await client.callTool({
      name: "flight_get",
      arguments: {
        flightId: "flight-1",
      },
    });

    const structured = result.structuredContent as {
      output: string | null;
      flight: { output?: string } | null;
    };

    // An empty reply is not duplicated text worth trimming: both copies stay.
    expect(structured.output).toBe("");
    expect(structured.flight?.output).toBe("");
  });

  test("bounded wait returns the latest flight state when the caller wait elapses", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => ({ usedBroker: true }),
      askAgentById: async () => ({ usedBroker: true }),
      getFlight: async () => ({
        sessionId: "session-1",
        id: "flight-1",
        invocationId: "inv-1",
        requesterId: "operator",
        targetAgentId: "hudson.main",
        state: "running",
        summary: "Still working",
      }),
      getInvocationLifecycle: async (_baseUrl, invocationId) => ({
        invocationId,
        flightId: "flight-1",
        state: "running",
        targetAgentId: "hudson.main",
      }),
      waitForFlight: async () => {
        throw new Error("Timed out waiting for flight flight-1.");
      },
      updateWorkItem: async () => {
        throw new Error("not used");
      },
    }, {
      OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
    });

    await client.listTools();
    const result = await client.callTool({
      name: "wait",
      arguments: {
        flightId: "flight-1",
        timeoutSeconds: 1,
      },
    });

    const structured = result.structuredContent as {
      found: boolean;
      terminal: boolean;
      waitStatus: string;
      output: string | null;
      flight: { state: string } | null;
      lifecycle: { state?: string; targetAgentId?: string } | null;
    };

    expect(structured.found).toBe(true);
    expect(structured.terminal).toBe(false);
    expect(structured.waitStatus).toBe("pending");
    expect(structured.output).toBe("Still working");
    expect(structured.flight?.state).toBe("running");
    expect(structured.lifecycle?.state).toBe("running");
    const content = result.content as Array<{ type: string; text: string }> | undefined;
    expect(content?.[0]?.text).toContain("Flight flight-1 is still running.");
  });

  test("updates a work item through the dedicated MCP tool", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "hudson.main",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => ({ usedBroker: true }),
      askAgentById: async () => ({ usedBroker: true }),
      updateWorkItem: async ({ workId, actorId, state, summary }) => ({
        id: workId,
        title: "Review the auth module",
        summary: summary ?? null,
        state: state ?? "working",
        acceptanceState: "pending",
        ownerId: actorId,
        nextMoveOwnerId: actorId,
        conversationId: "dm.operator.hudson",
        priority: "normal",
      }),
      waitForFlight: async () => {
        throw new Error("not used");
      },
    }, {
      OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
    });

    const result = await client.callTool({
      name: "work_update",
      arguments: {
        work: {
          workId: "work-1",
          state: "review",
          summary: "Ready for review",
        },
      },
    });

    const structured = result.structuredContent as {
      senderId: string;
      workId: string | null;
      workUrl: string | null;
      workItem: { state: string; summary: string | null } | null;
    };

    expect(structured.senderId).toBe("hudson.main");
    expect(structured.workId).toBe("work-1");
    expect(structured.workUrl).toBe("http://scout.test/work/work-1");
    expect(structured.workItem?.state).toBe("review");
    expect(structured.workItem?.summary).toBe("Ready for review");
  });

  test("routes a direct ask by label without whoami or agent_resolve preflight", async () => {
    const resolveSenderCalls: Array<{
      senderId: string | null | undefined;
      currentDirectory: string;
    }> = [];
    let receivedAsk:
      | {
          senderId: string;
          targetLabel: string;
          replyMode?: "inline" | "notify" | "none";
          currentDirectory: string;
          source?: string;
        }
      | undefined;
    const { client } = await connectTestServer(
      {
        resolveSenderId: async (senderId, currentDirectory) => {
          resolveSenderCalls.push({ senderId, currentDirectory });
          return "operator.main.mini";
        },
        resolveBrokerUrl: () => "http://broker.test",
        searchAgents: async () => {
          throw new Error("unexpected agent_search preflight");
        },
        resolveAgent: async () => {
          throw new Error("unexpected agent_resolve preflight");
        },
        sendMessage: async () => ({
          usedBroker: true,
          invokedTargets: [],
          unresolvedTargets: [],
        }),
        sendMessageToAgentIds: async () => ({
          usedBroker: true,
          invokedTargetIds: [],
          unresolvedTargetIds: [],
        }),
        askQuestion: async ({
          senderId,
          targetLabel,
          replyMode,
          currentDirectory,
          source,
        }) => {
          receivedAsk = { senderId, targetLabel, replyMode, currentDirectory, source };
          return {
            usedBroker: true,
            conversationId: "dm.operator.hudson",
            messageId: "msg-1",
            flight: {
              id: "flight-1",
              invocationId: "inv-1",
              requesterId: senderId,
              targetAgentId: "hudson.main",
              state: "running",
            },
          };
        },
        askAgentById: async () => {
          throw new Error("unexpected askAgentById path");
        },
        updateWorkItem: async () => {
          throw new Error("not used");
        },
        waitForFlight: async () => {
          throw new Error("not used");
        },
      },
      {
        OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test",
      },
    );

    const result = await client.callTool({
      name: "invocations_ask",
      arguments: {
        body: "Use the simplified Scout path. Do not call whoami or agent_resolve first.",
        targetLabel: "@hudson",
        replyMode: "none",
      },
    });

    const structured = result.structuredContent as {
      currentDirectory: string;
      senderId: string;
      targetAgentId: string | null;
      targetLabel: string | null;
      conversationId: string | null;
      messageId: string | null;
      flightId: string | null;
      delivery: string;
      followUrl: string | null;
      ids: {
        flightId: string | null;
        invocationId: string | null;
        conversationId: string | null;
        targetAgentId: string | null;
      };
      links: {
        follow: string | null;
        observe: string | null;
        tail: string | null;
        chat: string | null;
        agent: string | null;
      };
    };

    expect(resolveSenderCalls).toEqual([
      { senderId: undefined, currentDirectory: "/tmp/openscout-test" },
    ]);
    expect(receivedAsk).toMatchObject({
      senderId: "operator.main.mini",
      targetLabel: "@hudson",
      replyMode: "none",
      currentDirectory: "/tmp/openscout-test",
      source: "scout-mcp",
    });
    expect(structured.currentDirectory).toBe("/tmp/openscout-test");
    expect(structured.senderId).toBe("operator.main.mini");
    expect(structured.targetAgentId).toBe("hudson.main");
    expect(structured.targetLabel).toBe("@hudson");
    expect(structured.conversationId).toBe("dm.operator.hudson");
    expect(structured.messageId).toBe("msg-1");
    expect(structured.flightId).toBe("flight-1");
    expect(structured.delivery).toBe("none");
    expect(structured.ids).toMatchObject({
      flightId: "flight-1",
      invocationId: "inv-1",
      conversationId: "dm.operator.hudson",
      targetAgentId: "hudson.main",
    });
    const tailUrl =
      "http://scout.test/follow?view=tail&flightId=flight-1&invocationId=inv-1&conversationId=dm.operator.hudson&targetAgentId=hudson.main";
    const observeUrl = "http://scout.test/agents/hudson.main?tab=observe";
    expect(structured.followUrl).toBe(
      observeUrl,
    );
    expect(structured.links).toMatchObject({
      follow: structured.followUrl,
      observe: observeUrl,
      tail: tailUrl,
      chat: "http://scout.test/c/dm.operator.hudson",
      agent: "http://scout.test/agents/hudson.main?tab=message",
    });
    const content = result.content as Array<{ type: string; text: string }> | undefined;
    expect(content?.[0]).toEqual({
      type: "text",
      text: `Ask sent to hudson.main; flight flight-1. Observe agent: ${observeUrl} Scout tail: ${tailUrl}`,
    });
  });

  test("suggests agent_start when a precise ask target is unresolved", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-mcp-start-suggestion-"));
    tempPaths.add(tempRoot);
    mkdirSync(join(tempRoot, ".git"));
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async ({ targetLabel }) => ({
        usedBroker: true,
        unresolvedTarget: targetLabel,
      }),
      askAgentById: async () => {
        throw new Error("unexpected askAgentById path");
      },
      updateWorkItem: async () => {
        throw new Error("not used");
      },
      waitForFlight: async () => {
        throw new Error("not used");
      },
    });

    const result = await client.callTool({
      name: "invocations_ask",
      arguments: {
        body: "Have a new OpenScout Claude session review this.",
        targetLabel: "@openscout#claude?sonnet",
        currentDirectory: tempRoot,
      },
    });

    const structured = result.structuredContent as {
      unresolvedTargetLabel: string | null;
      startSuggestion: {
        tool: string;
        targetLabel: string | null;
        agentName: string | null;
        harness: string | null;
        model: string | null;
        projectPath: string;
      } | null;
    };
    const content = result.content as Array<{ type: string; text: string }> | undefined;

    expect(structured.unresolvedTargetLabel).toBe("@openscout#claude?sonnet");
    expect(structured.startSuggestion).toMatchObject({
      tool: "agent_start",
      targetLabel: "@openscout#claude?sonnet",
      agentName: "openscout",
      harness: "claude",
      model: "sonnet",
      projectPath: tempRoot,
    });
    expect(content?.[0]?.text).toContain(
      "Ask was not sent; unresolved target: @openscout#claude?sonnet.",
    );
    expect(content?.[0]?.text).toContain(
      "call agent_start with agentName=\"openscout\", harness=\"claude\", model=\"sonnet\"",
    );
  });

  test("blocks precise ask labels that resolve to a mismatched harness", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "resolved",
        candidate: {
          agentId: "openscout.main.codex",
          label: "@openscout.main",
          defaultLabel: "@openscout",
          displayName: "OpenScout",
          handle: "openscout",
          selector: "@openscout.main",
          defaultSelector: "@openscout",
          state: "idle",
          registrationKind: "configured",
          routable: true,
          harness: "codex",
          model: "gpt-5.4",
          workspace: "main",
          node: "mini",
          projectRoot: "/tmp/openscout-test",
          transport: "codex_app_server",
        },
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => {
        throw new Error("precise target mismatch should not route");
      },
      askAgentById: async () => {
        throw new Error("unexpected askAgentById path");
      },
      updateWorkItem: async () => {
        throw new Error("not used");
      },
      waitForFlight: async () => {
        throw new Error("not used");
      },
    });

    const result = await client.callTool({
      name: "invocations_ask",
      arguments: {
        body: "Have a new OpenScout Claude session review this.",
        targetLabel: "@openscout#claude?sonnet",
      },
    });

    const structured = result.structuredContent as {
      targetAgentId: string | null;
      unresolvedTargetLabel: string | null;
      targetDiagnostic: {
        kind?: string;
        resolvedCandidate?: { agentId: string; harness: string | null };
      } | null;
      startSuggestion: {
        agentName: string | null;
        harness: string | null;
        model: string | null;
      } | null;
    };
    const content = result.content as Array<{ type: string; text: string }> | undefined;

    expect(structured.targetAgentId).toBeNull();
    expect(structured.unresolvedTargetLabel).toBe("@openscout#claude?sonnet");
    expect(structured.targetDiagnostic).toMatchObject({
      kind: "target_constraint_mismatch",
      resolvedCandidate: {
        agentId: "openscout.main.codex",
        harness: "codex",
      },
    });
    expect(structured.startSuggestion).toMatchObject({
      agentName: "openscout",
      harness: "claude",
      model: "sonnet",
    });
    expect(content?.[0]?.text).toContain(
      "target constraints did not match any resolved agent",
    );
  });

  test("documents unresolved exact ask targets without inventing a start suggestion", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      resolveBrokerUrl: () => "http://broker.test",
      searchAgents: async () => [],
      resolveAgent: async () => ({
        kind: "unresolved",
        candidate: null,
        candidates: [],
      }),
      sendMessage: async () => ({
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [],
      }),
      sendMessageToAgentIds: async () => ({
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [],
      }),
      askQuestion: async () => {
        throw new Error("unexpected askQuestion path");
      },
      askAgentById: async ({ targetAgentId }) => ({
        usedBroker: true,
        unresolvedTargetId: targetAgentId,
      }),
      updateWorkItem: async () => {
        throw new Error("not used");
      },
      waitForFlight: async () => {
        throw new Error("not used");
      },
    });

    const result = await client.callTool({
      name: "invocations_ask",
      arguments: {
        body: "Review this.",
        targetAgentId: "ghost.main",
      },
    });

    const structured = result.structuredContent as {
      unresolvedTargetId: string | null;
      startSuggestion?: unknown;
      targetDiagnostic: {
        kind?: string;
        unresolvedTargetIds?: string[];
        startSuggestionAvailable?: boolean;
      } | null;
    };
    const content = result.content as Array<{ type: string; text: string }> | undefined;

    expect(structured.unresolvedTargetId).toBe("ghost.main");
    expect(structured.startSuggestion).toBeNull();
    expect(structured.targetDiagnostic).toMatchObject({
      kind: "exact_target_id_unresolved",
      unresolvedTargetIds: ["ghost.main"],
      startSuggestionAvailable: false,
    });
    expect(content?.[0]?.text).toContain(
      "Exact targetAgentId paths cannot infer agent_start arguments",
    );
  });
});


test("disconnect cancels an unfinished MCP notification wait", async () => {
  let waitSignal: AbortSignal | undefined;
  let cancelled = false;
  const { client } = await connectTestServer({
    resolveSenderId: async () => "operator",
    resolveBrokerUrl: () => "http://broker.test",
    askAgentById: async () => ({
      usedBroker: true,
      conversationId: "dm.operator.worker",
      messageId: "msg-1",
      flight: { id: "flight-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "worker", state: "running" },
    }),
    waitForFlight: async (_url, _id, options) => {
      waitSignal = options?.signal;
      expect(options?.invocationId).toBe("inv-1");
      return new Promise((_resolve, reject) => {
        waitSignal?.addEventListener("abort", () => { cancelled = true; reject(waitSignal?.reason); }, { once: true });
      });
    },
  }, { OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1" });
  await client.callTool({ name: "invocations_ask", arguments: { body: "Review", targetAgentId: "worker", replyMode: "notify" } });
  expect(waitSignal?.aborted).toBe(false);
  await client.close();
  expect(waitSignal?.aborted).toBe(true);
  expect(cancelled).toBe(true);
});

test("a Radar UUID in to sends the same FYI as targetSessionId", async () => {
  const id = "019251b8-10cf-7abc-a123-000000000001";
  const asks: ScoutAskCommand[] = [];
  const { client } = await connectTestServer({
    resolveSenderId: async () => "worker",
    scoutAskHandler: async (command) => {
      asks.push(command);
      return { ok: true, state: "queued", ids: { messageId: "msg-fyi" } };
    },
  });
  for (const target of [{ to: id }, { targetSessionId: id }]) {
    const result = await client.callTool({ name: "ask", arguments: { ...target, body: "Maintenance complete.", fyi: true } });
    expect(result.isError).not.toBe(true);
  }
  expect(asks.map(ask => [ask.to, ask.task?.fyi])).toEqual([[`session:${id}`, true], [`session:${id}`, true]]);
});

describe("explicit completion MCP contract", () => {
  const identity = { invocationId: "inv-1", flightId: "flt-1", revision: 0 };
  const context = { mode: "broker_reply", fromAgentId: "parent", toAgentId: "worker",
    conversationId: "dm.test", messageId: "msg-1", replyToMessageId: "msg-1", replyPath: "mcp_reply", completion: identity };

  test("refreshes the revision on every context read and fails closed when unavailable", async () => {
    let revision = 4;
    let available = true;
    const { client } = await connectTestServer({
      resolveBrokerUrl: () => "http://broker.test",
      getFlight: async (baseUrl, flightId) => {
        expect(baseUrl).toBe("http://broker.test");
        expect(flightId).toBe("flt-1");
        return available ? { id: flightId, invocationId: "inv-1", requesterId: "parent", targetAgentId: "worker",
          state: "running", metadata: { completion: { version: 1, revision, obligations: [] } } } : null;
      },
    }, { OPENSCOUT_REPLY_CONTEXT: JSON.stringify(context) });
    expect((await client.callTool({ name: "current_reply_context", arguments: {} })).structuredContent)
      .toMatchObject({ active: true, context: { completion: { ...identity, revision: 4 } } });
    revision = 7;
    expect((await client.callTool({ name: "current_reply_context", arguments: {} })).structuredContent)
      .toMatchObject({ context: { completion: { ...identity, revision: 7 } } });
    available = false;
    const missing = await client.callTool({ name: "current_reply_context", arguments: {} });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toBeUndefined();
  });

  test("does not reuse completion context for another invocation or worker", async () => {
    const { client } = await connectTestServer({
      resolveBrokerUrl: () => "http://broker.test",
      getFlight: async () => ({ id: "flt-1", invocationId: "inv-other", requesterId: "parent", targetAgentId: "worker",
        state: "running", metadata: { completion: { version: 1, revision: 3, obligations: [] } } }),
    }, { OPENSCOUT_REPLY_CONTEXT: JSON.stringify(context) });
    expect((await client.callTool({ name: "current_reply_context", arguments: {} })).isError).toBe(true);
  });

  test("passes explicit ask and parent receipt metadata without stripping fields", async () => {
    const asks: ScoutAskCommand[] = [];
    const completion = { mode: "explicit" };
    const relation = { kind: "joined", parentFlightId: "parent-flight" };
    const { client } = await connectTestServer({
      resolveSenderId: async () => "worker",
      scoutAskHandler: async (command) => {
        asks.push(command);
        return { ok: true, state: "queued", ids: { flightId: "flt-child", invocationId: "inv-child" },
          completion: { version: 1, revision: 0, obligations: [], invocationId: "inv-child", flightId: "flt-child" }, parentCompletion: { flightId: "parent-flight", revision: 5 } };
      },
    });
    const missing = await client.callTool({ name: "ask", arguments: { to: "id:child", body: "Review", relation, replyMode: "none" } });
    expect(missing.isError).toBe(true);
    expect(asks).toEqual([]);
    expect((await client.callTool({ name: "ask", arguments: { to: "id:child", body: "Review", completion, replyMode: "none" } })).isError).toBe(true);
    expect(asks).toEqual([]);
    const result = await client.callTool({ name: "ask", arguments: { targetSessionId: "child-session", body: "Review",
      completion, relation, requestId: "child-1", replyMode: "none" } });
    expect(result.isError).not.toBe(true);
    expect(asks).toEqual([expect.objectContaining({ to: "session:child-session", requestId: "child-1", completion, relation })]);
    expect(result.structuredContent).toMatchObject({ completion: { version: 1, revision: 0, obligations: [] },
      parentCompletion: { flightId: "parent-flight", revision: 5 } });
  });
});

describe("swarm follow links", () => {
  async function askWith(args: Record<string, unknown>) {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      scoutAskHandler: async () => ({ ok: true, state: "queued", ids: { flightId: "flt-1", invocationId: "inv-1", workId: "work-1" } }),
    }, { OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test" });
    const result = await client.callTool({ name: "ask", arguments: { to: "id:child", body: "Review", replyMode: "none", ...args } });
    expect(result.isError).not.toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    return { links: (result.structuredContent as { links: Record<string, string | null> }).links, text };
  }

  test("a plain ask has no swarm link", async () => {
    const { links, text } = await askWith({});
    expect(links.work).toBe("http://scout.test/work/work-1");
    expect(links.swarm ?? null).toBeNull();
    expect(text).not.toContain("Follow the swarm");
  });

  test("a joined child ask links its parent's swarm", async () => {
    const { links, text } = await askWith({ requestId: "child-1", relation: { kind: "joined", parentFlightId: "parent flight" } });
    expect(links.swarm).toBe("http://scout.test/swarms/parent%20flight");
    expect(links.work).toBe("http://scout.test/work/work-1");
    expect(text).toContain("Follow the task: http://scout.test/work/work-1 Follow the swarm: http://scout.test/swarms/parent%20flight");
  });

  test("a child work item links its parent work's swarm", async () => {
    const { links } = await askWith({ workItem: { title: "Child", parentId: "work-parent" } });
    expect(links.swarm).toBe("http://scout.test/swarms/work-parent");
  });

  test("an explicit plan envelope wins over the parent", async () => {
    expect((await askWith({ workItem: { title: "Child", parentId: "work-parent", metadata: { envelopeId: "env-1" } } })).links.swarm)
      .toBe("http://scout.test/swarms/env-1");
    expect((await askWith({ labels: ["scout.plan=plan-7"] })).links.swarm).toBe("http://scout.test/swarms/plan-7");
  });

  test("vercel_board_plan returns the plan's swarm link", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator",
      planBoardTasks: async request => ({ connectionId: request.connectionId, channel: request.channel, conversationId: "conv-room",
        tasks: [{ taskId: "11", state: "ready" }], swarm: true }),
    }, { OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.test" });
    const result = await client.callTool({ name: "vercel_board_plan", arguments: {
      connectionId: "c1", channel: "work", planningTaskId: "work-1", requestId: "r1", tasks: [{ text: "First" }],
    } });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ swarm: true, swarmUrl: "http://scout.test/swarms/work-1",
      links: { swarm: "http://scout.test/swarms/work-1" } });
    expect(required((result.content as Array<{ text: string }>).at(-1), "result").text).toBe("Follow the swarm: http://scout.test/swarms/work-1");
  });
});

test("pending reply subscriptions coalesce retries by canonical flight and release terminal ownership", async () => {
  const flight = { id: "retry-flight", invocationId: "retry-invocation", requesterId: "operator", targetAgentId: "worker", state: "running" as const };
  let waits = 0;
  const { promise: pendingFlight, resolve: complete } = Promise.withResolvers<import("../lib/core/broker/transport.ts").ScoutFlightRecord>();
  let terminal = false;
  const { client } = await connectTestServer({
    resolveSenderId: async () => "operator",
    resolveBrokerUrl: () => "http://broker.test",
    askAgentById: async () => ({ usedBroker: true, conversationId: "conversation", messageId: "message", flight }),
    waitForFlight: async () => {
      waits++;
      if (terminal) return { ...flight, state: "completed", output: "late result" };
      return pendingFlight;
    },
  }, { OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1" });
  const replies: unknown[] = [];
  client.setNotificationHandler(z.object({ method: z.literal("notifications/scout/reply"), params: z.any() }), note => { replies.push(note.params); });
  const retry = () => client.callTool({ name: "invocations_ask", arguments: { body: "Retry the same accepted work", targetAgentId: "worker", replyMode: "notify" } });
  for (let i = 0; i < 1000; i++) await retry();
  expect(waits).toBe(1);
  expect(replies).toHaveLength(0);
  terminal = true;
  complete({ ...flight, state: "completed", output: "late result" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ flightId: flight.id, status: "completed", output: "late result" });
  // Only active ownership is cached. A later terminal lookup can notify again;
  // the client does not accumulate a permanent deduplication history.
  await retry();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(waits).toBe(2);
  expect(replies).toHaveLength(2);
});

test("reply coalescing is per MCP server and disconnect cancels only its owned wait", async () => {
  const flight = { id: "shared-flight", invocationId: "shared-invocation", requesterId: "operator", targetAgentId: "worker", state: "running" as const };
  const signals: AbortSignal[] = [];
  let cancellations = 0;
  const dependencies = {
    resolveSenderId: async () => "operator",
    resolveBrokerUrl: () => "http://broker.test",
    askAgentById: async () => ({ usedBroker: true, conversationId: "conversation", messageId: "message", flight }),
    waitForFlight: async (_url: string, _id: string, options?: { signal?: AbortSignal }) => {
      const signal = required(options?.signal, "signal");
      signals.push(signal);
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => { cancellations++; reject(signal.reason); }, { once: true });
      });
    },
  };
  const first = await connectTestServer(dependencies, { OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1" });
  const second = await connectTestServer(dependencies, { OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "1" });
  for (let i = 0; i < 10; i++) {
    for (const { client } of [first, second]) await client.callTool({ name: "invocations_ask", arguments: { body: "still pending", targetAgentId: "worker", replyMode: "notify" } });
  }
  expect(signals).toHaveLength(2);
  await first.client.close();
  expect(cancellations).toBe(1);
  expect(signals.map(signal => signal.aborted)).toEqual([true, false]);
  await second.client.close();
  expect(cancellations).toBe(2);
});

describe("two-verb MCP contract", () => {
  test("registers only ask and reply for task sending; old tools have no definitions", async () => {
    const { client } = await connectTestServer({});
    const tools = (await client.listTools()).tools;
    for (const name of ["messages_send", "messages_reply", "sessions_reply", "notify_operator", "consult_operator"])
      expect(tools.some(tool => tool.name === name)).toBe(false);
    expect(tools.find(tool => tool.name === "ask")?.description).toContain("return on acceptance");
    expect(tools.find(tool => tool.name === "reply")?.description).toContain("first final wins");
    for (const word of ["fyi=true", "operator=true", "reply"]) expect(client.getInstructions()).toContain(word);
  });
  test.each([
    { to: "worker" },
    { operator: true },
    { operator: true, defaultAction: "staging", options: ["staging", "prod"], window: 60 },
    { operator: true, permission: true, because: "deploy blocked", subject: { kind: "show", itemId: "e".repeat(64), showId: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0" } },
    // A reason rides on an agent ask; --notify on an agent ask returns on acceptance.
    { to: "worker", because: "the release branch is red" },
    { projectPath: "/repo", harness: "claude", skill: "review", because: "the release branch is red" },
    { ref: "inv-parent", because: "scope changed" },
    { to: "worker", notify: true },
    { operator: true, fyi: true },
    { operator: true, fyi: true, notify: true },
    { channel: "shared", fyi: true },
    { ref: "inv-parent" },
    { ref: "inv-parent", cancel: true },
    { continue: "inv-finished", harness: "codex", on: "build-host" },
    { to: "worker", fyi: true },
  ])("ask routes %# once with stable retry identity and never waits by default", async route => {
    const calls: ScoutAskCommand[] = [];
    const { client } = await connectTestServer({
      resolveSenderId: async () => "sender",
      scoutAskHandler: async command => { calls.push(command); return { ok: true, state: "queued", ids: { messageId: "msg", ...(!route.fyi ? { flightId: "flight" } : {}) } }; },
      waitForFlight: async () => { throw new Error("default must not wait"); },
    });
    const result = await client.callTool({ name: "ask", arguments: { ...route, requestId: "stable", body: "payload" } });
    expect(result.isError).not.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ requestId: "stable", senderId: "sender", body: "payload", replyMode: "notify", task: { version: 1 } });
    for (const key of ["operator", "fyi", "ref", "continue", "cancel", "notify", "defaultAction", "options", "window", "permission", "because", "skill", "subject"] as const)
      if (key in route) expect((calls[0].task as Record<string, unknown>)[key]).toEqual((route as Record<string, unknown>)[key]);
  });
  test.each([
    { to: "worker", operator: true },
    { to: "worker", permission: true, because: "deploy blocked" },
    { channel: "shared" },
    { operator: true, fyi: true, options: ["yes"] },
    { operator: true, defaultAction: "yes", permission: true },
    { ref: "task", harness: "codex" },
    { continue: "task", relation: { kind: "continuation", parentFlightId: "parent" }, requestId: "id" },
    { to: "worker", typo: true },
    { to: "worker", targetSessionId: "session" },
  ])("invalid ask %# never calls the broker", async route => {
    let calls = 0;
    const { client } = await connectTestServer({ resolveSenderId: async () => "sender",
      scoutAskHandler: async () => { calls++; throw new Error("must not dispatch"); } });
    const result = await client.callTool({ name: "ask", arguments: { ...route, body: "payload" } });
    expect(result.isError).toBe(true);
    expect(calls).toBe(0);
  });
  test.each([{ ref: "task" }, { ref: "task", progress: true }, { ref: "task", failed: true }, { to: "message" }])
    ("reply %# uses the canonical reply path", async flags => {
      const replies: unknown[] = [];
      const { client } = await connectTestServer({ resolveSenderId: async () => "worker",
        replyTask: async input => { replies.push(input); return { messageId: "answer" }; } });
      const result = await client.callTool({ name: "reply", arguments: { ...flags, body: "answer", requestId: "retry" } });
      expect(result.isError).not.toBe(true);
      expect(replies).toEqual([expect.objectContaining({ ...flags, body: "answer", requestId: "retry", senderId: "worker" })]);
    });
  test("reply validates route and outcome before dispatch and never reports success on broker failure", async () => {
    let calls = 0;
    const { client } = await connectTestServer({ resolveSenderId: async () => "worker",
      replyTask: async () => { calls++; throw new Error("canonical reply unavailable"); } });
    for (const flags of [{}, { ref: "task", to: "message" }, { ref: "task", progress: true, failed: true }, { to: "message", failed: true }])
      expect((await client.callTool({ name: "reply", arguments: { ...flags, body: "answer" } })).isError).toBe(true);
    expect(calls).toBe(0);
    const failed = await client.callTool({ name: "reply", arguments: { ref: "task", body: "answer", requestId: "retry" } });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toContain("canonical reply unavailable");
    expect(calls).toBe(1);
  });
});

test("show MCP is discoverable and sends local path, caption and resolved caller", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; body: Record<string, unknown> & { caller: { currentDirectory: string; actorId?: string; metadata?: object } } }> = [];
  try {
    globalThis.fetch = (async (input, init) => {
      requests.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({ show: { id: "show-test" } }, { status: 201 });
    }) as typeof fetch;
    const { client } = await connectTestServer({ resolveBrokerUrl: () => "http://127.0.0.1:43997", resolveSenderId: async () => "agent-test" });
    const tools = await client.listTools();
    const tool = tools.tools.find(t => t.name === "show");
    expect(tool?.description).toContain("screenshot"); expect(tool?.description).toContain("document");
    const result = await client.callTool({ name: "show", arguments: { path: "preview.mp4", caption: "The working flow" } });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ id: "show-test" });
    expect(requests).toEqual([{ path: "/v1/shows", body: { path: "preview.mp4", caption: "The working flow", caller: { actorId: "agent-test", currentDirectory: "/tmp/openscout-test", metadata: { sessionId: "019ddb1b-test-thread", harness: "codex" } } } }]);
  } finally { globalThis.fetch = originalFetch; }
});

test("show, post and notify MCP act from the caller's directory when the server started elsewhere", async () => {
  const originalFetch = globalThis.fetch;
  const project = mkdtempSync(join(tmpdir(), "mcp-caller-directory-"));
  tempPaths.add(project);
  mkdirSync(join(project, "brief"));
  writeFileSync(join(project, "brief", "README.md"), "# Project brief\n\nReady to review.\n");
  const requests: Array<{ path: string; body: Record<string, unknown> & { caller: { currentDirectory: string; actorId?: string; metadata?: object } } }> = [];
  const senders: string[] = [];
  try {
    globalThis.fetch = (async (input, init) => {
      requests.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({ show: { id: "show-test" }, post: { id: "post-test" } }, { status: 201 });
    }) as typeof fetch;
    const { client } = await connectTestServer({
      resolveBrokerUrl: () => "http://127.0.0.1:43997",
      resolveSenderId: async (_senderId, currentDirectory) => { senders.push(currentDirectory); return "agent-test"; },
    });
    const tools = (await client.listTools()).tools;
    for (const name of ["show", "post", "notify"]) {
      expect(tools.find(t => t.name === name)?.inputSchema.properties).toHaveProperty("currentDirectory");
    }
    const call = async (name: string, args: Record<string, unknown>) =>
      expect((await client.callTool({ name, arguments: args })).isError).not.toBe(true);
    await call("show", { path: "brief", currentDirectory: project });
    await call("post", { text: "Shipped", file: "shot.png", currentDirectory: project });
    await call("notify", { title: "Done", currentDirectory: project });
    await call("show", { path: "shot.png", currentDirectory: "nested" });
    await call("show", { path: "shot.png", currentDirectory: "  " });

    expect(senders).toEqual([project, project, project, "/tmp/openscout-test/nested", "/tmp/openscout-test"]);
    const [brief, post, , nested, blank] = requests;
    expect(brief.body).toMatchObject({ path: join(project, "brief", "README.md"), title: "Project brief", caller: { currentDirectory: project } });
    expect(post.body).toMatchObject({ file: "shot.png", caller: { currentDirectory: project } });
    expect(nested.body.caller.currentDirectory).toBe("/tmp/openscout-test/nested");
    expect(blank.body.caller.currentDirectory).toBe("/tmp/openscout-test");
    // The runtime's schemas are strict: the directory travels only inside caller.
    for (const request of requests) expect(request.body).not.toHaveProperty("currentDirectory");
  } finally { globalThis.fetch = originalFetch; }
});

test("a remote principal cannot choose the directory show and post publish from", async () => {
  const originalFetch = globalThis.fetch;
  const requests: { caller: { currentDirectory: string } }[] = [];
  try {
    globalThis.fetch = (async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ post: { id: "post-test" } }, { status: 201 });
    }) as typeof fetch;
    const { client } = await connectTestServer({ resolveBrokerUrl: () => "http://127.0.0.1:43997", resolveSenderId: async () => "agent-remote" }, {}, true);
    const tools = (await client.listTools()).tools;
    for (const name of ["show", "post", "notify"]) {
      expect(tools.find(t => t.name === name)?.inputSchema.properties).not.toHaveProperty("currentDirectory");
    }
    expect((await client.callTool({ name: "show", arguments: { path: "notes.md", currentDirectory: "/private" } })).isError).toBe(true);
    await client.callTool({ name: "post", arguments: { text: "Hi", file: "notes.md", currentDirectory: "/private" } });
    expect(requests.map(body => body.caller.currentDirectory)).toEqual(["/tmp/openscout-test"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("show MCP shares with the team through the Scout app, and a refusal never hides the work", async () => {
  const originalFetch = globalThis.fetch;
  const shares: unknown[] = [];
  let refuse = false;
  try {
    globalThis.fetch = (async (input, init) => {
      if (new URL(String(input)).pathname === "/v1/shows") return Response.json({ show: { id: "show-test" }, url: "http://127.0.0.1/show" }, { status: 201 });
      shares.push(JSON.parse(String(init?.body)));
      return refuse ? Response.json({ error: "person_not_found", people: ["Ben"] }, { status: 400 })
        : Response.json({ link: "https://openscout.app/shared/x/y", reader: "everyone", spaceTitle: "Design", expires: null });
    }) as typeof fetch;
    const { client } = await connectTestServer({ resolveBrokerUrl: () => "http://127.0.0.1:43997", resolveSenderId: async () => "agent-test" });
    const shared = await client.callTool({ name: "show", arguments: { path: "preview.mp4", share: "everyone", shareDays: 7 } });
    expect(shares).toEqual([{ showId: "show-test", reader: "everyone", days: 7 }]);
    expect(shared.structuredContent).toMatchObject({ id: "show-test", shared: { link: "https://openscout.app/shared/x/y", with: "everyone in Design" } });
    refuse = true;
    const refused = await client.callTool({ name: "show", arguments: { path: "preview.mp4", share: "Bne" } });
    expect(refused.isError).not.toBe(true);
    expect(refused.structuredContent).toMatchObject({ id: "show-test", shareError: expect.stringContaining("Choose one of: Ben.") });
    expect((await client.callTool({ name: "show", arguments: { path: "preview.mp4", shareDays: 7 } })).isError).toBe(true);
    expect(shares).toHaveLength(2);
  } finally { globalThis.fetch = originalFetch; }
});

test("show MCP keeps removal and restoration distinct from publishing", async () => {
  const requests: unknown[] = [];
  const id = "16c752aa-0060-42f5-911b-b5ca75b63bb5";
  const dir = mkdtempSync(join(tmpdir(), "mcp-show-"));
  tempPaths.add(dir);
  const socket = join(dir, "show.sock");
  const keys = ["OPENSCOUT_BROKER_PORT", "OPENSCOUT_BROKER_SOCKET_PATH", "OPENSCOUT_BROKER_SOCKET_ONLY"];
  const saved = new Map(keys.map(key => [key, process.env[key]]));
  let refusal: Response | undefined;
  const runtime = Bun.serve({
    unix: socket,
    async fetch(request) {
      const body = await request.json() as { removed: boolean; dryRun: boolean };
      requests.push([request.method, new URL(request.url).pathname, body]);
      return refusal ?? Response.json({ id, ...body, count: 1, changed: true });
    },
  });
  try {
    // Visibility writes are local. Exercise the socket without allowing an HTTP fallback.
    process.env.OPENSCOUT_BROKER_PORT = "1";
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = socket;
    process.env.OPENSCOUT_BROKER_SOCKET_ONLY = "1";
    const { client } = await connectTestServer({ resolveBrokerUrl: () => "http://127.0.0.1:1" });
    const tool = (await client.listTools()).tools.find(t => t.name === "show");
    expect(tool?.inputSchema.properties).toMatchObject({ remove: expect.anything(), restore: expect.anything(), dryRun: expect.anything() });
    for (const args of [{ remove: id, dryRun: true }, { remove: id, currentDirectory: dir }, { restore: id, dryRun: true }, { restore: id }]) {
      const result = await client.callTool({ name: "show", arguments: args });
      expect(result.structuredContent).toMatchObject({ id, removed: !!args.remove, dryRun: !!args.dryRun });
    }
    for (const args of [
      { remove: id, restore: id }, { remove: id, path: "file.txt" }, { restore: id, caption: "" }, { restore: id, paths: [] },
      { path: "file.txt", dryRun: true }, { dryRun: false }, { remove: "../wrong" }, { remove: id, dryRun: "true" }, { remove: id, dry_run: true },
    ]) {
      expect((await client.callTool({ name: "show", arguments: args })).isError).toBe(true);
    }
    expect(requests).toEqual([[true, true], [true, false], [false, true], [false, false]].map(([removed, dryRun]) =>
      ["POST", `/v1/shows/${id}/visibility`, { removed, dryRun }]));
    for (const response of [
      Response.json({ error: "not_found" }, { status: 404 }),
      Response.json({ id, removed: true, count: 1, changed: true, dryRun: true }),
    ]) {
      refusal = response;
      expect((await client.callTool({ name: "show", arguments: { remove: id } })).isError).toBe(true);
    }
    expect(requests).toHaveLength(6);
  } finally {
    for (const [key, previous] of saved) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    await runtime.stop(true);
  }
});

test("show MCP does not expose visibility to a remote principal or the read-only Codex Canvas", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = (async () => { calls++; throw new Error("unexpected request"); }) as unknown as typeof fetch;
    const remote = await connectTestServer({}, {}, true);
    const canvas = await connectTestServer({}, { OPENSCOUT_MCP_PROFILE: "codex" });
    for (const { client } of [remote, canvas]) {
      const tool = (await client.listTools()).tools.find(t => t.name === "show");
      expect(tool?.inputSchema.properties).toBeDefined();
      expect(tool?.inputSchema.properties).not.toHaveProperty("remove");
      expect(tool?.inputSchema.properties).not.toHaveProperty("restore");
      const result = await client.callTool({ name: "show", arguments: { remove: "16c752aa-0060-42f5-911b-b5ca75b63bb5" } });
      expect(result.isError).toBe(true);
    }
    const preview = await canvas.client.callTool({ name: "show", arguments: { title: "Test", content: "Preview only" } });
    expect(preview.structuredContent).toMatchObject({ audience: "Canvas" });
    expect(calls).toBe(0);
  } finally { globalThis.fetch = originalFetch; }
});

test("room writes over MCP send this session's agent id and never the operator", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; body: Record<string, unknown> & { caller: { currentDirectory: string; actorId?: string; metadata?: object } } }> = [];
  try {
    globalThis.fetch = (async (input, init) => {
      requests.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({ channelId: "chn-1", messageId: "msg-1", actorId: "agent-test", createdAt: 1 });
    }) as typeof fetch;
    // The real resolver turns an operator claim into the session's agent id.
    const { client } = await connectTestServer({ resolveBrokerUrl: () => "http://127.0.0.1:43997", resolveSenderId: async (senderId) => senderId && senderId !== "operator" ? senderId : "agent-test" });
    const say = (await client.listTools()).tools.find(t => t.name === "room_say");
    expect(JSON.stringify(say?.inputSchema)).not.toContain("defaults to operator");
    await client.callTool({ name: "room_say", arguments: { room: "release-sync", body: "green" } });
    await client.callTool({ name: "room_say", arguments: { room: "release-sync", body: "green", actorId: "operator" } });
    await client.callTool({ name: "room_say", arguments: { room: "release-sync", body: "green", actorId: "reviewer" } });
    await client.callTool({ name: "room_convene", arguments: { title: "sync", participants: ["operator"] } });
    expect(requests.map(request => [request.path, request.body.actorId ?? request.body.createdByActorId])).toEqual([
      ["/v1/rooms/messages", "agent-test"],
      ["/v1/rooms/messages", "agent-test"],
      ["/v1/rooms/messages", "reviewer"],
      ["/v1/rooms/convene", "agent-test"],
    ]);
  } finally { globalThis.fetch = originalFetch; }
});

test("post MCP carries its posting guidance and sends text, file, links and caller", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; body: Record<string, unknown> & { caller: { currentDirectory: string; actorId?: string; metadata?: object } } }> = [];
  try {
    globalThis.fetch = (async (input, init) => {
      requests.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({ post: { id: "post-test" } }, { status: 201 });
    }) as typeof fetch;
    const { client } = await connectTestServer({ resolveBrokerUrl: () => "http://127.0.0.1:43997", resolveSenderId: async () => "agent-test" });
    const tool = (await client.listTools()).tools.find(t => t.name === "post");
    for (const phrase of ["Post when", "you're blocked", "Don't post", "acknowledgements", "short, plain and confident"]) expect(tool?.description).toContain(phrase);
    const result = await client.callTool({ name: "post", arguments: { text: "The header ships", file: "shot.png", links: [{ url: "https://example.test/pr/1" }], milestone: true } });
    expect(result.isError).not.toBe(true);
    expect(requests).toEqual([{ path: "/v1/posts", body: { text: "The header ships", file: "shot.png", links: [{ url: "https://example.test/pr/1" }], milestone: true, caller: { actorId: "agent-test", currentDirectory: "/tmp/openscout-test", metadata: { sessionId: "019ddb1b-test-thread", harness: "codex" } } } }]);
  } finally { globalThis.fetch = originalFetch; }
});

test("work_retry forwards the work id and optional idempotent attempt and returns runtime diagnostics", async () => {
  const calls: unknown[] = [];
  const { client } = await connectTestServer({ retryWorkItem: async input => {
    calls.push(input);
    if (input.attempt === 2) throw new Error("Next retry attempt is 1; reuse an earlier attempt only to recover its receipt.");
    return { workId: input.workId, attempt: input.attempt ?? 1, requestId: "retry-key", invocationId: "new-ask", flightId: "new-flight" };
  } });
  const result = await client.callTool({ name: "work_retry", arguments: { workId: "work-1", attempt: 1 } });
  expect(calls).toEqual([{ workId: "work-1", attempt: 1 }]);
  expect(result.structuredContent).toEqual({ workId: "work-1", attempt: 1, requestId: "retry-key", invocationId: "new-ask", flightId: "new-flight" });
  const refused = await client.callTool({ name: "work_retry", arguments: { workId: "work-1", attempt: 2 } });
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused.content)).toContain("Next retry attempt is 1");
  await client.callTool({ name: "work_retry", arguments: { workId: "work-1" } });
  expect(calls.at(-1)).toEqual({ workId: "work-1" });
});

test("derived_read, derived_write and derived_pending go through their broker dependencies", async () => {
  const calls: Array<[string, unknown]> = [];
  const { client } = await connectTestServer({
    resolveSenderId: async () => "agent-curator",
    readDerivedRecord: async (query) => {
      calls.push(["read", query]);
      return { status: "stale", currentVersion: "r3.u200", record: { kind: "presentation", sourceVersion: "r3.u100" } } as never;
    },
    writeDerivedRecord: async (request) => {
      calls.push(["write", request]);
      return request.sourceVersion === "r3.u200"
        ? { status: "written", record: { kind: request.kind } } as never
        : { status: "stale", currentVersion: "r3.u200" };
    },
    readDerivedPending: async (limit) => {
      calls.push(["pending", limit]);
      return [{ workId: "work-1", kind: "presentation", station: "waiting", sourceVersion: "r3.u200", status: "stale", dispatchable: true }];
    },
  });
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  expect(names).toEqual(expect.arrayContaining(["derived_read", "derived_write", "derived_pending"]));

  const read = await client.callTool({ name: "derived_read", arguments: { workId: "work-1", kind: "presentation" } });
  expect(read.structuredContent).toEqual({ status: "stale", currentVersion: "r3.u200", record: { kind: "presentation", sourceVersion: "r3.u100" } });

  const stale = await client.callTool({ name: "derived_write", arguments: { workId: "work-1", kind: "presentation", sourceVersion: "r3.u100", body: { primary: "shot-1" } } });
  expect(stale.structuredContent).toEqual({ senderId: "agent-curator", status: "stale", currentVersion: "r3.u200" });
  const written = await client.callTool({ name: "derived_write", arguments: { workId: "work-1", kind: "presentation", sourceVersion: "r3.u200", body: { primary: "shot-1" }, producerVersion: "curator@2" } });
  expect(written.structuredContent).toEqual({ senderId: "agent-curator", status: "written", currentVersion: null });

  const pending = await client.callTool({ name: "derived_pending", arguments: { limit: 5 } });
  expect((pending.structuredContent as { pending: unknown[] }).pending).toEqual([
    { workId: "work-1", kind: "presentation", station: "waiting", sourceVersion: "r3.u200", status: "stale", dispatchable: true },
  ]);

  expect(calls).toEqual([
    ["read", { workId: "work-1", kind: "presentation" }],
    ["write", { workId: "work-1", kind: "presentation", sourceVersion: "r3.u100", body: { primary: "shot-1" }, producerId: "agent-curator", producerKind: "agent" }],
    ["write", { workId: "work-1", kind: "presentation", sourceVersion: "r3.u200", body: { primary: "shot-1" }, producerId: "agent-curator", producerKind: "agent", producerVersion: "curator@2" }],
    ["pending", 5],
  ]);
});

describe("MCP crew role resolution and whoami summary", () => {
  test("ask resolves role, walks fallback, honors explicit runtime/to override, accepts antigravity runtime, and errors clearly when unconfigured", async () => {
    const receivedCommands: Array<Record<string, unknown>> = [];
    const { client } = await connectTestServer({
      resolveSenderId: async () => "lane-owner",
      scoutAskHandler: async (command) => {
        receivedCommands.push(command as unknown as Record<string, unknown>);
        return {
          ok: true,
          state: "queued",
          ids: { flightId: "flt-crew-1", invocationId: "inv-crew-1" },
        };
      },
      resolveCrewRole: async (role) => {
        if (role === "worker") {
          return {
            ok: true,
            role: "worker",
            source: "global",
            binding: { runtime: "codex", fallback: ["antigravity/gemini-fixture"] },
            profile: null,
            selectedRuntime: "antigravity/gemini-fixture",
            selectedSpec: { harness: "antigravity", model: "gemini-fixture" },
            usedFallback: true,
            rungs: [],
            issues: [],
          };
        }
        return {
          ok: false,
          code: "role_unconfigured",
          role,
          error: `crew role "${role}" is not configured. Configure it with: scout crew set ${role} <runtime>`,
          issues: [],
        };
      },
    });

    // 1. Role resolves through fallback
    const byRole = await client.callTool({
      name: "ask",
      arguments: { role: "worker", body: "Run package tests" },
    });
    expect((byRole.structuredContent as { ok: boolean }).ok).toBe(true);
    expect(receivedCommands[0]).toMatchObject({
      harness: "antigravity",
      model: "gemini-fixture",
      runtimeLiteral: "antigravity/gemini-fixture",
      crewRole: "worker",
    });

    // 2. Explicit runtime takes precedence over role (including antigravity/<model>) and clears ignored crewRole
    const withExplicitRuntime = await client.callTool({
      name: "ask",
      arguments: { role: "unconfigured", runtime: "antigravity/gemini-fixture", body: "Check layout" },
    });
    expect((withExplicitRuntime.structuredContent as { ok: boolean }).ok).toBe(true);
    expect(receivedCommands[1]).toMatchObject({
      harness: "antigravity",
      model: "gemini-fixture",
      runtimeLiteral: "antigravity/gemini-fixture",
    });
    expect(receivedCommands[1]?.crewRole).toBeUndefined();

    // 3. Explicit to takes precedence over role and clears ignored crewRole
    const withExplicitTo = await client.callTool({
      name: "ask",
      arguments: { role: "unconfigured", to: "reviewer", body: "Review PR" },
    });
    expect((withExplicitTo.structuredContent as { ok: boolean }).ok).toBe(true);
    expect(receivedCommands[2]).toMatchObject({
      to: "reviewer",
    });
    expect(receivedCommands[2]?.crewRole).toBeUndefined();

    // 4. Unconfigured role without explicit override returns actionable error
    const unconfigured = await client.callTool({
      name: "ask",
      arguments: { role: "advisor", body: "Critique this design" },
    });
    expect(unconfigured.structuredContent).toMatchObject({
      ok: false,
      state: "failed",
      error: {
        code: "invalid_request",
        message: expect.stringContaining("scout crew set advisor <runtime>"),
      },
    });
  });

  test("bridge whoami returns identity alone in both representations", async () => {
    const { client } = await connectTestServer({ resolveSenderId: async () => "bridge-agent" }, {}, true);
    const result = await client.callTool({ name: "whoami", arguments: {} });
    expect(result.structuredContent).toEqual({ defaultSenderId: "bridge-agent" });
    expect(JSON.stringify(result.content)).not.toMatch(/openscout-test|broker.test|stateDir/);
  });

  test("whoami surfaces compact crew summary with available roles and active seat posture", async () => {
    const { client } = await connectTestServer({
      resolveSenderId: async () => "lane-owner",
      loadCrewSummary: async () => ({
        activePreset: "balanced",
        activeSeat: {
          role: "lane",
          runtime: "antigravity/gemini-fixture",
          profile: {
            id: "lane",
            label: "Lane owner",
            economics: "Strong judgment + high efficiency · one per active lane",
            posture: "Owns a coherent lane end-to-end.",
          },
        },
        availableRoles: [
          { role: "lane", runtime: "antigravity/gemini-fixture" },
          { role: "worker", runtime: "codex", pool: 4 },
        ],
      }),
    });

    const whoami = await client.callTool({
      name: "whoami",
      arguments: { currentDirectory: "/tmp/repo" },
    });
    expect(whoami.structuredContent).toMatchObject({
      defaultSenderId: "lane-owner",
      crew: {
        activePreset: "balanced",
        activeSeat: { role: "lane", runtime: "antigravity/gemini-fixture" },
        availableRoles: [
          { role: "lane", runtime: "antigravity/gemini-fixture" },
          { role: "worker", runtime: "codex", pool: 4 },
        ],
      },
    });
  });

  test("exposes read-only session_radar and session_peek tools in the default local profile", async () => {
    const radarCalls: Array<Record<string, unknown>> = [];
    const fleetRadarCalls: Array<Record<string, unknown>> = [];
    const briefCalls: Array<Record<string, unknown>> = [];
    const { client } = await connectTestServer(
      {
        readSessionRadar: async (input) => {
          radarCalls.push(input);
          return {
            schema: "scout.session-radar/v1",
            nodeId: "node-1",
            scannedAt: 1_700_000_000_000,
            availability: "available",
            totalMatched: 1,
            truncated: false,
            sessions: [
              {
                identity: { nodeId: "node-1", harness: "codex", nativeSessionId: "sess-1" },
                links: [{ kind: "agent", id: "tlm" }],
                title: "Milestone audit",
                cwd: "/tmp/openscout-test",
                repoName: "scout",
                branch: "feat/live-session-briefs",
                activity: {
                  state: "working",
                  lastActivityAt: 1_700_000_000_000,
                  ageSeconds: 3,
                  activeTool: "bash",
                },
                headline: "Checking open branches",
                changedFileCount: 2,
                hasBlocker: false,
              },
            ],
          };
        },
        readSessionFleetRadar: async (input) => {
          fleetRadarCalls.push(input);
          return {
            schema: "scout.session-fleet-radar/v1",
            scannedAt: 1_700_000_000_000,
            perMachineLimit: input.limit ?? 8,
            machines: [
              {
                host: "local-box",
                nodeId: "node-1",
                local: true,
                status: "ok",
                availability: "available",
                scannedAt: 1_700_000_000_000,
                returned: 1,
                totalMatched: 1,
                truncated: false,
              },
            ],
            waitingOnOperator: [
              {
                host: "peer-a",
                local: false,
                identity: { nodeId: "node-2", harness: "codex", nativeSessionId: "sess-wait" },
                links: [],
                handle: "sess-wait",
                title: "Deploy",
                cwd: "/home/dev/api",
                repoName: "api",
                branch: "main",
                activity: {
                  state: "waiting_for_approval",
                  lastActivityAt: 1_700_000_000_000,
                  ageSeconds: 12,
                  activeTool: "exec_command",
                },
                goal: "Deploy API",
                headline: "Waiting on approval",
                files: [],
                changedFileCount: 0,
                hasBlocker: true,
                blockers: ["Awaiting approval for exec_command: npm publish"],
                approval: "Awaiting approval for exec_command: npm publish",
                parentSessionId: null,
                subagentId: null,
                agentNickname: null,
              },
            ],
            workingNow: [],
            recentlyFinished: [],
            cantSee: [
              {
                host: "peer-b",
                nodeId: "node-3",
                local: false,
                kind: "refused",
                why: "it has not enrolled this machine",
                fix: "scout mesh enroll https://peer-b:43110 --tier control",
                fixOn: "this machine",
              },
            ],
          };
        },
        readSessionBrief: async (input) => {
          briefCalls.push(input);
          return {
            schema: "scout.session-brief/v1",
            identity: { nodeId: "node-1", harness: "codex", nativeSessionId: "sess-1" },
            links: [{ kind: "agent", id: "tlm" }],
            title: "Milestone audit",
            cwd: "/tmp/openscout-test",
            activity: {
              state: "working",
              lastActivityAt: 1_700_000_000_000,
              ageSeconds: 3,
              activeTool: "bash",
            },
            workspace: {
              available: true,
              repoRoot: "/tmp/openscout-test",
              repoName: "scout",
              branch: "feat/live-session-briefs",
              headCommit: "1234abc",
              dirtyFiles: ["packages/cli/src/cli/commands/radar.ts"],
              changedCount: 1,
              ahead: 0,
              behind: 0,
            },
            goal: "Verify milestone status across repos.",
            latestIntent: "Inspecting CLI test coverage.",
            recentActions: [
              {
                kind: "command",
                tool: "bash",
                target: "bun test packages/cli",
                status: "running",
                at: 1_700_000_000_000,
              },
            ],
            touchedFiles: [
              {
                path: "packages/cli/src/cli/commands/radar.ts",
                state: "modified",
                touches: 2,
                lastTouchedAt: 1_700_000_000_000,
              },
            ],
            blockers: [],
            coverage: {
              transcriptBytes: 4096,
              headTailTruncated: false,
              gitAvailable: true,
              redacted: true,
              scannedAt: 1_700_000_000_000,
            },
          };
        },
      },
      { OPENSCOUT_MCP_PROFILE: "default" },
    );

    const radarResult = await client.callTool({
      name: "session_radar",
      arguments: { project: ".", activeOnly: true, limit: 10 },
    });
    expect(radarResult.isError).not.toBe(true);
    expect(radarCalls).toEqual([
      { project: "/tmp/openscout-test", activeOnly: true, limit: 10 },
    ]);
    expect(radarResult.structuredContent).toMatchObject({
      schema: "scout.session-radar/v1",
      totalMatched: 1,
    });
    expect((radarResult.content as Array<{ text?: string }>)[0]?.text).toContain("tlm (codex)");

    const peekResult = await client.callTool({
      name: "session_peek",
      arguments: { ref: "tlm", harness: "codex" },
    });
    expect(peekResult.isError).not.toBe(true);
    expect(briefCalls).toEqual([{ ref: "tlm", harness: "codex" }]);
    expect(peekResult.structuredContent).toMatchObject({
      schema: "scout.session-brief/v1",
      goal: "Verify milestone status across repos.",
    });
    expect((peekResult.content as Array<{ text?: string }>)[0]?.text).toContain(
      "session:  node-1/codex/sess-1 (tlm)",
    );

    const remoteRadarResult = await client.callTool({
      name: "session_radar",
      arguments: { on: "remote-box", project: "openscout", activeOnly: true, since: "24h" },
    });
    expect(remoteRadarResult.isError).not.toBe(true);
    expect(radarCalls[1]).toEqual({ on: "remote-box", project: "openscout", activeOnly: true, maxAgeSeconds: 86_400 });

    const allRadarResult = await client.callTool({
      name: "session_radar",
      arguments: { all: true },
    });
    expect(allRadarResult.isError).not.toBe(true);
    expect(radarCalls[2]).toEqual({ all: true });

    const remotePeekResult = await client.callTool({
      name: "session_peek",
      arguments: { on: "remote-box", ref: "sess-1" },
    });
    expect(remotePeekResult.isError).not.toBe(true);
    expect(briefCalls[1]).toEqual({ on: "remote-box", ref: "sess-1" });

    const refresh = { on: "remote-box", ref: "node-1/codex/sess-1" };
    const refreshed = await client.callTool({ name: "scout_session_peek", arguments: refresh });
    expect(briefCalls[2]).toEqual(refresh);
    expect(refreshed.structuredContent).toEqual(remotePeekResult.structuredContent);

    const allHostsResult = await client.callTool({
      name: "session_radar",
      arguments: { allHosts: true, project: ".", activeOnly: true, since: "4h", limit: 6 },
    });
    expect(allHostsResult.isError).not.toBe(true);
    expect(fleetRadarCalls).toEqual([
      { project: ".", activeOnly: true, maxAgeSeconds: 14_400, limit: 6 },
    ]);
    expect(allHostsResult.structuredContent).toMatchObject({
      schema: "scout.session-fleet-radar/v1",
      perMachineLimit: 6,
      waitingOnOperator: [{ host: "peer-a", approval: "Awaiting approval for exec_command: npm publish" }],
      cantSee: [{ host: "peer-b", why: "it has not enrolled this machine" }],
    });
    const fleetText = (allHostsResult.content as Array<{ text?: string }>)[0]?.text ?? "";
    expect(fleetText).toContain("Waiting on the operator (1):");
    expect(fleetText).toContain("approval: Awaiting approval for exec_command: npm publish");
    expect(fleetText).toContain("Can't see (1):");
    expect(fleetText).toContain("peer-b: it has not enrolled this machine");

    const conflictingResult = await client.callTool({
      name: "session_radar",
      arguments: { allHosts: true, on: "remote-box" },
    });
    expect(conflictingResult.isError).toBe(true);
  });

  test("promotes bare launch profile names in MCP ask to into runtimeProfile", async () => {
    const seen: Array<{ to?: string; runtimeProfile?: string; projectPath?: string }> = [];
    const { client } = await connectTestServer({
      scoutAskHandler: async (command) => {
        seen.push({
          to: command.to,
          runtimeProfile: command.runtimeProfile,
          projectPath: command.projectPath,
        });
        return {
          ok: true,
          state: "queued",
          ids: { flightId: "flt-profile-to", taskId: "work-profile-to" },
        };
      },
    });

    const direct = await client.callTool({
      name: "ask",
      arguments: { to: "Fable", body: "Quick second opinion" },
    });
    expect(direct.isError).not.toBe(true);

    const withProject = await client.callTool({
      name: "ask",
      arguments: { to: "@Opus", projectPath: "/tmp/other-repo", body: "Audit auth" },
    });
    expect(withProject.isError).not.toBe(true);

    expect(seen).toEqual([
      { to: undefined, runtimeProfile: "fable", projectPath: undefined },
      { to: undefined, runtimeProfile: "opus", projectPath: "/tmp/other-repo" },
    ]);
  });

  test("never defaults MCP sender identity to operator outside a project", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "scout-mcp-sender-"));
    try {
      const { client } = await connectTestServer(
        {
          // No runtime answers here, so there is no broker context to borrow a sender from.
          resolveBrokerUrl: () => "http://127.0.0.1:9",
        },
        {
          OPENSCOUT_AGENT: "",
          OPENSCOUT_OPERATOR_NAME: "operator",
        },
      );
      const whoami = await client.callTool({
        name: "whoami",
        arguments: { currentDirectory: tempDir },
      });
      const structured = whoami.structuredContent as { defaultSenderId: string };
      expect(structured.defaultSenderId).not.toBe("operator");
      expect(structured.defaultSenderId.length).toBeGreaterThan(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("a model-supplied operator sender becomes the session's agent id", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "scout-mcp-sender-"));
    try {
      const { client } = await connectTestServer(
        { resolveBrokerUrl: () => "http://127.0.0.1:9" },
        { OPENSCOUT_AGENT: "" },
      );
      const operatorName = resolveOperatorName();
      const sender = async (senderId: string) => ((await client.callTool({
        name: "whoami",
        arguments: { currentDirectory: tempDir, senderId },
      })).structuredContent as { defaultSenderId: string }).defaultSenderId;
      const sessionDefault = ((await client.callTool({
        name: "whoami",
        arguments: { currentDirectory: tempDir },
      })).structuredContent as { defaultSenderId: string }).defaultSenderId;
      expect(sessionDefault).not.toBe("operator");
      expect(await sender("operator")).toBe(sessionDefault);
      expect(await sender(operatorName)).toBe(sessionDefault);
      expect(await sender("builder-agent")).toBe("builder-agent");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("ask supports combining on + profile with logical repo name", async () => {
    const captured: unknown[] = [];
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      scoutAskHandler: async (cmd) => {
        captured.push(cmd);
        return { ok: true, state: "queued", ids: { targetAgentId: "x.peer-box", flightId: "flt-remote-1", invocationId: "inv-remote-1" } };
      },
    });
    const res = await client.callTool({
      name: "ask",
      arguments: {
        on: "peer-box",
        profile: "opus",
        projectPath: "demo-repo",
        body: "Review module boundaries",
      },
    });
    expect(res.isError).not.toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      host: "peer-box",
      runtimeProfile: "opus",
      projectPath: "demo-repo",
      body: "Review module boundaries",
    });
  });

  test("ask accepts canonical <nodeId>/<harness>/<sessionId> refs, on + projectPath session qualifiers, fyi=true, and session=fork", async () => {
    const captured: ScoutAskCommand[] = [];
    const { client } = await connectTestServer({
      resolveSenderId: async () => "operator.main",
      scoutAskHandler: async (cmd) => {
        captured.push(cmd);
        return {
          ok: true,
          state: cmd.task?.fyi ? "completed" : "queued",
          ids: {
            targetAgentId: "flat-claude-5d3b8e14",
            sessionId: "5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38",
            conversationId: "dm.remote",
            messageId: "msg-1",
            ...(cmd.task?.fyi ? {} : { flightId: "flt-remote-2", invocationId: "inv-remote-2" }),
          },
        };
      },
    });

    // 1. Canonical ref from search/radar + fyi=true + remote projectPath qualifier
    const fyiRes = await client.callTool({
      name: "ask",
      arguments: {
        to: "peer-box-openscout/claude/5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38",
        projectPath: "~/dev/site",
        fyi: true,
        body: "Sharing the updated inline Radar view.",
      },
    });
    expect(fyiRes.isError).not.toBe(true);
    expect(captured[0]).toMatchObject({
      to: "peer-box-openscout/claude/5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38",
      sessionProjectPath: "~/dev/site",
      task: { fyi: true },
    });

    // 2. targetSessionId + on + projectPath + session="fork"
    const forkRes = await client.callTool({
      name: "ask",
      arguments: {
        on: "peer-box",
        projectPath: "/Users/dev/site",
        targetSessionId: "5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38",
        session: "fork",
        body: "Review how this component fits the site palette.",
      },
    });
    expect(forkRes.isError).not.toBe(true);
    expect(captured[1]).toMatchObject({
      to: "session:5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38",
      host: "peer-box",
      sessionProjectPath: "/Users/dev/site",
      session: "fork",
    });
  });

  test("providers supports on and allHosts fleet queries and rejects combining remote flags with watch", async () => {
    const { client } = await connectTestServer({
      readProviderUsageAllHosts: async () => ({
        schema: "scout.fleet-provider-usage/v1",
        generatedAt: 1_770_000_000_000,
        hosts: [
          {
            host: "peer-box",
            nodeId: "peer-box-openscout",
            local: false,
            status: "error",
            error: "unreachable",
          },
        ],
      }),
      readProviderUsageOnMachine: async (machine) => ({
        host: machine,
        nodeId: `${machine}-openscout`,
        local: false,
        harnesses: [{ harness: "codex", total: 1, online: 1, working: 0, lastSeenAt: 1_770_000_000_000 }],
        usage: {
          schema: "scout.provider-usage/v1",
          origin: "runtime",
          availability: "unknown",
          refresh: "not_requested",
          coverage: { endpointsScanned: 1, truncated: false },
          generatedAt: 1_770_000_000_000,
          generatedAtIso: new Date(1_770_000_000_000).toISOString(),
          generatedAtLocal: "now",
          providers: [],
        },
      }),
    });

    const fleetRes = await client.callTool({
      name: "providers",
      arguments: { allHosts: true },
    });
    expect(fleetRes.isError).not.toBe(true);
    expect(fleetRes.structuredContent).toMatchObject({
      schema: "scout.fleet-provider-usage/v1",
    });

    const remoteRes = await client.callTool({
      name: "providers",
      arguments: { on: "peer-box" },
    });
    expect(remoteRes.isError).not.toBe(true);
    expect(remoteRes.structuredContent).toMatchObject({
      host: "peer-box",
      nodeId: "peer-box-openscout",
      harnesses: [{ harness: "codex", total: 1, online: 1, working: 0 }],
    });

    const conflict = await client.callTool({
      name: "providers",
      arguments: { on: "peer-box", allHosts: true },
    });
    expect(conflict.isError).toBe(true);
  });
});
