import { readBrokerRows } from "./test-helpers/read-broker-rows.js";
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { namedChannelNaturalKey, type ScoutDispatchRecord } from "@openscout/protocol";

import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();

describe("broker daemon Scout dispatch", () => {
  test("routes ambiguous invocations through scout dispatch and posts a scout message", async () => {
    const harness = await broker.startBroker();
    await broker.seedBasicConversation(harness);

    const baseAgent = {
      kind: "agent" as const,
      definitionId: "scoutie",
      displayName: "Scoutie",
      labels: ["test"],
      selector: "@scoutie",
      defaultSelector: "@scoutie",
      agentClass: "general" as const,
      capabilities: ["chat", "invoke"] as const,
      wakePolicy: "on_demand" as const,
      homeNodeId: harness.nodeId,
      authorityNodeId: harness.nodeId,
      advertiseScope: "local" as const,
    };

    await broker.postJson(harness.baseUrl, "/v1/agents", {
      ...baseAgent,
      id: "scoutie.mini.main",
      handle: "scoutie.mini.main",
      metadata: {
        definitionId: "scoutie",
        workspaceQualifier: "main",
        nodeQualifier: "mini",
      },
    });

    await broker.postJson(harness.baseUrl, "/v1/agents", {
      ...baseAgent,
      id: "scoutie.main.mini",
      handle: "scoutie.main.mini",
      metadata: {
        definitionId: "scoutie",
        workspaceQualifier: "main",
        nodeQualifier: "mini",
      },
    });

    const response = await broker.postJson<{
      accepted: boolean;
      invocationId: string;
      dispatch?: {
        id: string;
        kind: string;
        askedLabel: string;
        candidates: Array<{ agentId: string }>;
      };
    }>(harness.baseUrl, "/v1/invocations", {
      id: "inv-scout-1",
      requesterId: "operator",
      requesterNodeId: harness.nodeId,
      targetAgentId: "scoutie",
      targetLabel: "@scoutie",
      action: "consult",
      task: "who are you?",
      conversationId: "channel.shared",
      ensureAwake: true,
      stream: false,
      createdAt: Date.now(),
    });

    expect(response.accepted).toBe(true);
    expect(response.dispatch?.kind).toBe("ambiguous");
    expect(response.dispatch?.askedLabel).toBe("@scoutie");
    expect(response.dispatch?.candidates.map((candidate) => candidate.agentId).sort()).toEqual([
      "scoutie.main.mini",
      "scoutie.mini.main",
    ]);

    const dispatchEntries = readBrokerRows(harness.controlHome, "control-plane", "SELECT payload_json FROM scout_dispatches")
      .map(row => ({ dispatch: JSON.parse(row.payload_json) }));
    const journal = readBrokerRows(harness.controlHome, "spine", "SELECT data_json FROM message")
      .map(row => ({ kind: "message.record", message: JSON.parse(row.data_json) }));
    expect(dispatchEntries).toHaveLength(1);
    expect(dispatchEntries[0].dispatch?.kind).toBe("ambiguous");
    expect(dispatchEntries[0].dispatch?.askedLabel).toBe("@scoutie");

    const scoutMessages = journal.filter(
      (entry) => entry.kind === "message.record" && entry.message?.actorId === "scout",
    );
    expect(scoutMessages).toHaveLength(1);
    expect(scoutMessages[0].message?.class).toBe("system");
    expect(scoutMessages[0].message?.metadata?.scoutDispatch?.id).toBe(dispatchEntries[0].dispatch?.id);
  }, 15_000);

  test("keeps an ask that was refused before it had an invocation, once per request", async () => {
    const harness = await broker.startBroker();
    const ask = (requestId: string, rest: object) => broker.postJsonStatus(harness.baseUrl, "/v1/deliver", {
      requestId, requesterId: "grok.reviewer", body: `Review ${requestId}.`, intent: "consult", ...rest,
    });
    const badPath = { target: { kind: "project_path", projectPath: "/work/overview" }, execution: { harness: "claude", model: "gpt-6-astra" } };
    const first = await ask("bad-path", badPath);
    expect(first.status).toBe(400);
    await ask("bad-path", badPath);
    const unknown = await ask("no-agent", { target: { kind: "agent_label", label: "@ghost-target" } });
    expect(unknown.status).toBe(422);
    // An unroutable FYI is kept too, marked so it is not taken for an ask.
    await ask("fyi", { ...badPath, intent: "tell" });

    const { dispatches } = await broker.getJson<{ dispatches: ScoutDispatchRecord[] }>(harness.baseUrl, "/v1/dispatches");
    expect(dispatches.map((dispatch) => [dispatch.kind, dispatch.requesterId, dispatch.request])).toEqual([
      [expect.any(String), "grok.reviewer", expect.objectContaining({ requestId: "fyi", intent: "tell" })],
      ["unknown", "grok.reviewer", { requestId: "no-agent", intent: "consult", body: "Review no-agent." }],
      ["failed", "grok.reviewer", { requestId: "bad-path", intent: "consult", body: "Review bad-path.", projectPath: "/work/overview", harness: "claude", model: "gpt-6-astra" }],
    ]);
    expect(dispatches[2]!.detail).toContain("/work/overview does not exist");
    // The caller already has the request text.
    expect(JSON.stringify(unknown.body)).not.toContain("Review no-agent.");
  }, 15_000);

  test("keeps the text of each unroutable ask, bounded, once per request", async () => {
    const harness = await broker.startBroker();
    const asks = {
      "bad-harness": { target: { kind: "project_path", projectPath: harness.controlHome }, execution: { harness: "nope" } },
      "no-host": { target: { kind: "session_id", sessionId: "sess.abcdefgh", host: "nohost" } },
      "long-body": { target: { kind: "agent_label", label: "@ghost-target" }, body: "x".repeat(9_000) },
    };
    for (const [requestId, rest] of Object.entries(asks)) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { status } = await broker.postJsonStatus(harness.baseUrl, "/v1/deliver", {
          requestId, requesterId: "grok.reviewer", body: `Review ${requestId}.`, intent: "consult", ...rest,
        });
        expect(status).toBeGreaterThanOrEqual(400);
      }
    }

    const { dispatches } = await broker.getJson<{ dispatches: ScoutDispatchRecord[] }>(harness.baseUrl, "/v1/dispatches");
    expect(dispatches.map((dispatch) => [dispatch.request?.requestId, dispatch.request?.body]).reverse()).toEqual([
      ["bad-harness", "Review bad-harness."],
      ["no-host", "Review no-host."],
      ["long-body", `${"x".repeat(8_000)}…`],
    ]);
  }, 15_000);

  test("emits scout dispatch without a message when the invocation carries no conversation", async () => {
    const harness = await broker.startBroker();

    const response = await broker.postJson<{ accepted: boolean; dispatch?: { kind: string } }>(
      harness.baseUrl,
      "/v1/invocations",
      {
        id: "inv-scout-2",
        requesterId: "operator",
        requesterNodeId: harness.nodeId,
        targetAgentId: "@ghost-target",
        targetLabel: "@ghost-target",
        action: "consult",
        task: "knock knock",
        ensureAwake: true,
        stream: false,
        createdAt: Date.now(),
      },
    );

    expect(response.accepted).toBe(true);
    expect(response.dispatch?.kind).toBe("unknown");

    const dispatchEntries = readBrokerRows(harness.controlHome, "control-plane", "SELECT payload_json FROM scout_dispatches")
      .map(row => ({ dispatch: JSON.parse(row.payload_json) }));
    const journal = readBrokerRows(harness.controlHome, "spine", "SELECT data_json FROM message")
      .map(row => ({ kind: "message.record", message: JSON.parse(row.data_json) }));
    expect(dispatchEntries).toHaveLength(1);

    const scoutMessages = journal.filter(
      (entry) => entry.kind === "message.record" && entry.message?.actorId === "scout",
    );
    expect(scoutMessages).toHaveLength(0);
  }, 15_000);
});
