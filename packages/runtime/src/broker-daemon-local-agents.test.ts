import { describe, expect, test } from "bun:test";
import { realpathSync, appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { namedChannelNaturalKey } from "@openscout/protocol";

import { execSystemFile } from "./system-probes/exec.js";
import { stageAgentWorkspaceClone } from "./agent-workspace-clone.js";
import type { RuntimeRegistrySnapshot } from "./registry.js";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();

describe("broker daemon local agent routing", () => {
  test("starts a cardless project session when the project path has no registered participant", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "implicit-project");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {});
    // Claude has trusted this folder, so the cardless session keeps tmux;
    // an untrusted folder would route to headless claude_stream_json.
    writeFileSync(join(controlHome, ".claude.json"), JSON.stringify({
      projects: { [join(controlHome, "projects")]: { hasTrustDialogAccepted: true } },
    }));

    const harness = await broker.startBroker({
      controlHome,
      env: {
        HOME: controlHome,
        CLAUDE_CONFIG_DIR: "",
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
      },
    });

    const response = await broker.postJson<{
      kind: string;
      accepted: boolean;
      targetAgentId?: string;
      receipt?: { targetAgentId?: string };
      flight?: { targetAgentId: string; state: string };
    }>(harness.baseUrl, "/v1/deliver", {
      id: "deliver-project-auto-card",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "project_path",
        projectPath: "~/projects/implicit-project",
      },
      body: "Review this project without a pre-created card.",
      intent: "consult",
      ensureAwake: false,
      createdAt: Date.now(),
    });

    expect(response.kind).toBe("delivery");
    expect(response.accepted).toBe(true);
    expect(response.targetAgentId).toMatch(/^session-/);
    expect(response.receipt?.targetAgentId).toBe(response.targetAgentId);
    expect(response.flight?.targetAgentId).toBe(response.targetAgentId);
    expect(response.flight?.state).toBe("queued");

    const snapshot = await broker.readSnapshot<{
      actors: Record<string, { kind: string; displayName?: string; handle?: string; metadata?: Record<string, unknown> }>;
      agents: Record<string, unknown>;
      endpoints: Record<string, {
        agentId: string;
        harness?: string;
        transport?: string;
        projectRoot?: string;
        metadata?: Record<string, unknown>;
      }>;
    }>(harness.baseUrl);
    expect(snapshot.actors[response.targetAgentId!]?.handle).toMatch(/^project-/);
    expect(snapshot.actors[response.targetAgentId!]?.displayName).toMatch(/^implicit-project-/);
    expect(snapshot.actors[response.targetAgentId!]).toEqual(expect.objectContaining({
      kind: "session",
      metadata: expect.objectContaining({
        cardless: true,
        handle: expect.stringMatching(/^project-/),
        projectRoot,
      }),
    }));
    expect(snapshot.agents[response.targetAgentId!]).toBeUndefined();
    expect(Object.values(snapshot.endpoints)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: response.targetAgentId,
        harness: "claude",
        transport: "tmux",
        projectRoot,
        metadata: expect.objectContaining({
          cardless: true,
          pendingExternalSession: true,
        }),
      }),
    ]));
  }, 15_000);

  test("dev broker only creates an owned workspace for an explicit isolation ask", async () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "scout-ask-workspaces-")));
    broker.temporaryDirectories.add(project);
    const git = async (...args: string[]) => (await execSystemFile("git", args, { cwd: project, timeoutMs: 5_000 })).stdout;
    await git("init", "-qb", "main");
    writeFileSync(join(project, ".gitignore"), "node_modules/\n.scout-worktrees/\n");
    await git("add", ".gitignore");
    await git("config", "user.name", "Test");
    await git("config", "user.email", "test@example.test");
    await git("commit", "-qm", "base");
    mkdirSync(join(project, "node_modules"));
    writeFileSync(join(project, "node_modules", "fixture"), "dependency");
    const clone = await stageAgentWorkspaceClone(project);
    await clone?.dispose();
    const harness = await broker.startBroker({ devInstance: true, startupTimeoutMs: 15_000, env: { OPENSCOUT_CORE_AGENTS: "" } });
    const ask = (requestId: string, isolate: boolean) => broker.postJson<{ targetAgentId: string; accepted: boolean; flight: { id: string; invocationId: string }; machine?: unknown }>(
      harness.baseUrl, "/v1/deliver", {
        requestId,
        target: { kind: "project_path", projectPath: project },
        execution: { harness: "claude", session: "new", placement: "background" },
        invocationMetadata: isolate ? { askWorkspace: "new_worktree" } : {},
        intent: "consult", ensureAwake: false, body: isolate ? "Edit the fixture." : "Read the fixture.",
      },
    );
    const shared = await ask("read-workspace", false);
    expect(shared.accepted).toBe(true);
    // The answer says how the machine it landed on is, though this agent is brand new.
    expect(shared.machine).toMatchObject({ nodeId: harness.nodeId, local: true, state: { cpu: { cores: expect.any(Number) } } });
    expect(await broker.getJson(harness.baseUrl, "/v1/mesh/node-state")).toMatchObject({ machine: { cpu: { cores: expect.any(Number) } } });
    expect(await broker.getJson(harness.baseUrl, `/v1/mesh/node-state?agentId=${shared.targetAgentId}`)).not.toHaveProperty("machine");
    expect(existsSync(join(project, ".scout-worktrees"))).toBe(false);

    const isolated = await ask("write-workspace", true);
    expect(isolated.accepted).toBe(true);
    const snapshot = await broker.readSnapshot<RuntimeRegistrySnapshot>(harness.baseUrl);
    const endpoints = Object.values(snapshot.endpoints);
    expect(endpoints.find((endpoint) => endpoint.agentId === shared.targetAgentId)?.cwd).toBe(project);
    const worker = endpoints.find((endpoint) => endpoint.agentId === isolated.targetAgentId);
    expect(worker?.cwd).not.toBe(project);
    const ownership = worker?.metadata?.workspaceOwnership as { sessionId: string; path: string; branch: string };
    expect(ownership?.sessionId).toBe(isolated.targetAgentId);
    expect(ownership?.path).toBe(worker?.cwd);
    expect(ownership?.branch).toMatch(/^scout\//);
    const cwd = worker!.cwd!;
    expect(existsSync(join(cwd, ".gitignore"))).toBe(true);
    if (clone) expect(readFileSync(join(cwd, "node_modules", "fixture"), "utf8")).toBe("dependency");
    writeFileSync(join(cwd, "result"), "captured by retirement");
    const second = {
      id: "second-workspace-flight", invocationId: "second-workspace-invocation",
      targetAgentId: isolated.targetAgentId, requesterId: "operator", startedAt: Date.now(),
    };
    await broker.postJson(harness.baseUrl, "/v1/flights", { ...second, state: "running" });
    expect((await broker.readSnapshot<RuntimeRegistrySnapshot>(harness.baseUrl))
      .flights[second.id]?.state).toBe("running");
    await broker.postJson(harness.baseUrl, "/v1/flights", {
      ...isolated.flight, targetAgentId: isolated.targetAgentId, requesterId: "operator",
      state: "completed", completedAt: Date.now(),
    });
    // The first terminal-event attempt starts after one second.
    await Bun.sleep(2_000);
    expect(existsSync(cwd)).toBe(true);
    await broker.postJson(harness.baseUrl, "/v1/flights", {
      ...second, state: "completed", completedAt: Date.now(),
    });
    expect(await broker.waitFor(async () => existsSync(cwd), (exists) => !exists, {
      attempts: 175, intervalMs: 200,
    })).toBe(false);
    expect(await git("cat-file", "blob", `${ownership.branch}:result`)).toBe("captured by retirement");
  }, 60_000);

  test("resolves a fresh session's card and preserves its observed runtime in channel history", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "scout-joiner-project-"));
    broker.temporaryDirectories.add(projectRoot);
    const harness = await broker.startBroker({ devInstance: true, env: { OPENSCOUT_CORE_AGENTS: "" } });
    const ask = await broker.postJson<{
      targetAgentId: string;
      flight: { id: string; invocationId: string };
    }>(harness.baseUrl, "/v1/deliver", {
      requestId: "launch-joiner",
      target: { kind: "project_path", projectPath: projectRoot },
      execution: { harness: "claude", session: "new", model: "opus" },
      intent: "consult", ensureAwake: false, body: "Read the project.",
    });
    const actorId = ask.targetAgentId;
    const snapshot = await broker.readSnapshot<{
      agents: Record<string, unknown>;
      endpoints: Record<string, { id: string; agentId: string }>;
    }>(harness.baseUrl);
    expect(snapshot.agents[actorId]).toBeUndefined();
    const endpoint = Object.values(snapshot.endpoints).find(endpoint => endpoint.agentId === actorId)!;
    const cardPath = `/v1/agent-cards?agentId=${encodeURIComponent(actorId)}`;
    type Card = { agentId: string; displayName: string; harness: string; metadata: { model?: string } };
    const initial = await broker.getJson<{ cards: Card[] }>(harness.baseUrl, cardPath);
    expect(initial.cards).toEqual([expect.objectContaining({ agentId: actorId, harness: "claude" })]);
    expect(initial.cards[0]?.metadata.model).toBeUndefined();

    await broker.waitFor(
      () => broker.readSnapshot<{ flights: Record<string, { metadata?: { dispatchOutcome?: { status?: string } } }> }>(harness.baseUrl),
      snapshot => snapshot.flights[ask.flight.id]?.metadata?.dispatchOutcome?.status === "queued_until_online",
    );
    await broker.postJson(harness.baseUrl, "/v1/flights", {
      ...ask.flight, targetAgentId: actorId, requesterId: "operator", state: "running",
      metadata: { dispatchAck: { endpointId: endpoint.id, acknowledgedAt: Date.now(), executionResolution: {
        harness: { observed: "claude" }, model: { observed: "claude-fable-5.2" },
      } } },
    });
    const { cards } = await broker.getJson<{ cards: Card[] }>(harness.baseUrl, cardPath);
    expect(cards[0]?.metadata.model).toBe("claude-fable-5.2");
    const unfiltered = await broker.getJson<{ cards: Card[] }>(harness.baseUrl, "/v1/agent-cards");
    expect(unfiltered.cards.some(card => card.agentId === actorId)).toBe(false);

    const request = {
      requestId: "post-as-joiner", caller: { actorId, nodeId: harness.nodeId },
      target: { kind: "channel", channel: "questions" },
      intent: "task_ask", task: { version: 1, fyi: true }, body: "Here is what I found.",
      messageMetadata: { senderContext: { agentId: actorId, cwd: projectRoot, worktree: "unknown", model: "client-model" } },
    };
    const posted = await broker.postJson<{ conversation: { id: string }; message: { id: string } }>(
      harness.baseUrl, "/v1/deliver", request,
    );
    expect(await broker.postJson(harness.baseUrl, "/v1/deliver", request)).toEqual(posted);
    const messages = await broker.getJson<Array<{ id: string; metadata: Record<string, unknown> }>>(
      harness.baseUrl, `/v1/messages?conversationId=${posted.conversation.id}`,
    );
    const stamped = {
      agentId: actorId, displayName: cards[0]?.displayName, cwd: projectRoot, worktree: "unknown",
      harness: "claude", model: "claude-fable-5.2",
    };
    expect(messages.find(message => message.id === posted.message.id)?.metadata.senderContext).toEqual(stamped);

    // A reply by message ref and a channel post that names an agent take other
    // admission paths. Both must stamp the observed runtime, not the client's model.
    const otherRoot = mkdtempSync(join(tmpdir(), "scout-joiner-other-"));
    broker.temporaryDirectories.add(otherRoot);
    const other = await broker.postJson<{ targetAgentId: string }>(harness.baseUrl, "/v1/deliver", {
      requestId: "launch-other", target: { kind: "project_path", projectPath: otherRoot },
      execution: { harness: "claude", session: "new" }, intent: "consult", ensureAwake: false, body: "Wait.",
    });
    const otherSnapshot = await broker.readSnapshot<{ endpoints: Record<string, { agentId: string; sessionId?: string }> }>(harness.baseUrl);
    const otherSessionId = Object.values(otherSnapshot.endpoints)
      .find(endpoint => endpoint.agentId === other.targetAgentId)?.sessionId;
    expect(otherSessionId).toEqual(expect.any(String));
    const clientContext = { senderContext: { agentId: actorId, cwd: projectRoot, worktree: "unknown", model: "client-model" } };
    const refReply = await broker.postJson<{ message: { id: string; conversationId: string } }>(harness.baseUrl, "/v1/deliver", {
      requestId: "reply-by-ref", caller: { actorId, nodeId: harness.nodeId },
      target: { kind: "binding_ref", ref: `ref:${posted.message.id}` },
      intent: "tell", body: "Following up.", messageMetadata: clientContext,
    });
    const mention = await broker.postJson<{ message: { id: string; conversationId: string } }>(harness.baseUrl, "/v1/deliver", {
      requestId: "mention-in-channel", caller: { actorId, nodeId: harness.nodeId },
      target: { kind: "session_id", sessionId: otherSessionId, value: `session:${otherSessionId}` }, channel: "questions",
      intent: "tell", ensureAwake: false, body: "Can you check this?", messageMetadata: clientContext,
    });
    expect(refReply.message.conversationId).toBe(posted.conversation.id);
    expect(mention.message.conversationId).toBe(posted.conversation.id);
    const after = await broker.getJson<Array<{ id: string; metadata: Record<string, unknown> }>>(
      harness.baseUrl, `/v1/messages?conversationId=${posted.conversation.id}`,
    );
    for (const id of [refReply.message.id, mention.message.id]) {
      expect(after.find(message => message.id === id)?.metadata.senderContext).toEqual(stamped);
    }
  }, 15_000);

  test("keeps a fresh Claude ask and its work durable when the work page is unavailable", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "scout-work-page-project-"));
    broker.temporaryDirectories.add(projectRoot);
    // Disable the read model alone. Disabling the whole auxiliary database
    // would also remove the durable work records this test exercises.
    const preload = join(projectRoot, "work-page-unavailable.ts");
    writeFileSync(preload, `
      import { SpineBrokerStore } from ${JSON.stringify(join(import.meta.dir, "spine-broker-store.ts"))};
      const status = SpineBrokerStore.prototype.statusSnapshot;
      SpineBrokerStore.prototype.statusSnapshot = function () {
        return { ...status.call(this), state: "unavailable", healthy: false };
      };
    `);
    const harness = await broker.startBroker({
      devInstance: true, preload,
      env: { OPENSCOUT_CORE_AGENTS: "" },
    });
    const ask = {
      requestId: "dev-work-page-unavailable",
      target: { kind: "project_path", projectPath: projectRoot },
      execution: { harness: "claude", session: "new" },
      intent: "task_ask",
      task: { version: 1 },
      body: "Check this project.",
      ensureAwake: false,
      workItem: { id: "work-page-unavailable", title: "Check this project" },
    };
    // `machine` is how the host is at each answer; everything else is the record.
    const recorded = async () => {
      const { machine, ...rest } = await broker.postJson<{ machine?: unknown }>(harness.baseUrl, "/v1/deliver", ask);
      expect(machine).toMatchObject({ nodeId: harness.nodeId });
      return rest;
    };
    const response = await recorded();
    const records = await broker.getJson<Array<{ id: string; kind: string }>>(
      harness.baseUrl, "/v1/collaboration/records",
    );
    expect(records).toContainEqual(expect.objectContaining({ id: ask.workItem.id, kind: "work_item" }));
    expect(existsSync(join(harness.controlHome, "control-plane.sqlite"))).toBe(true);
    expect(response).toMatchObject({
      accepted: true,
      flight: { id: expect.any(String) },
      workItem: { id: ask.workItem.id },
      workPageUnavailable: true,
    });
    expect(await recorded()).toEqual(response);
  }, 15_000);

  test("applies a broker runtime profile to a fresh current-project session", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "profile-project");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {});

    const harness = await broker.startBroker({
      controlHome,
      env: {
        HOME: controlHome,
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
      },
    });

    const response = await broker.postJson<{
      accepted: boolean;
      targetAgentId?: string;
    }>(harness.baseUrl, "/v1/deliver", {
      id: "deliver-profile-opus",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "runtime_profile",
        profile: "opus",
        projectPath: projectRoot,
        reasoningEffort: "high",
      },
      body: "Review this project with the Opus profile.",
      intent: "consult",
      ensureAwake: false,
      createdAt: Date.now(),
    });

    expect(response.accepted).toBe(true);
    expect(response.targetAgentId).toMatch(/^session-/);
    const snapshot = await broker.readSnapshot<{
      endpoints: Record<string, {
        agentId: string;
        harness?: string;
        projectRoot?: string;
        metadata?: Record<string, unknown>;
      }>;
    }>(harness.baseUrl);
    expect(Object.values(snapshot.endpoints)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: response.targetAgentId,
        harness: "claude",
        projectRoot,
        metadata: expect.objectContaining({
          model: "claude-opus-5-6",
          reasoningEffort: "high",
          launchArgs: ["--model", "claude-opus-5-6", "--effort", "high"],
        }),
      }),
    ]));
  }, 15_000);

  test("rejects unsupported ACP runtime profile effort before creating a session", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "profile-project");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {});

    const harness = await broker.startBroker({
      controlHome,
      env: {
        HOME: controlHome,
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
      },
    });

    for (const profile of ["grok", "kimi"]) {
      const response = await broker.postJsonStatus(harness.baseUrl, "/v1/deliver", {
        id: `deliver-profile-${profile}-effort`,
        caller: {
          actorId: "operator",
          nodeId: harness.nodeId,
        },
        target: {
          kind: "runtime_profile",
          profile,
          projectPath: projectRoot,
          reasoningEffort: "high",
        },
        body: `Review this project with the ${profile} profile.`,
        intent: "consult",
        ensureAwake: false,
        createdAt: Date.now(),
      });

      expect(response.status).toBe(422);
      expect(response.body).toEqual(expect.objectContaining({
        kind: "rejected",
        accepted: false,
        reason: "invalid_target",
        rejection: expect.objectContaining({
          kind: "unparseable",
          askedLabel: `profile:${profile}`,
        }),
      }));
    }

    const snapshot = await broker.readSnapshot<{
      endpoints: Record<string, { metadata?: Record<string, unknown> }>;
    }>(harness.baseUrl);
    expect(Object.values(snapshot.endpoints).filter((endpoint) =>
      endpoint.metadata?.cardless === true
    )).toHaveLength(0);
  }, 15_000);

  test("uses stream JSON only when the cardless Claude backup transport is explicit", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "stream-json-backup");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {});

    const harness = await broker.startBroker({
      controlHome,
      env: {
        HOME: controlHome,
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
        OPENSCOUT_CLAUDE_CARDLESS_TRANSPORT: "claude_stream_json",
      },
    });

    const response = await broker.postJson<{
      accepted: boolean;
      targetAgentId?: string;
    }>(harness.baseUrl, "/v1/deliver", {
      id: "deliver-project-stream-json-backup",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "project_path",
        projectPath: projectRoot,
      },
      body: "Use the explicitly configured backup transport.",
      intent: "consult",
      ensureAwake: false,
      createdAt: Date.now(),
    });

    expect(response.accepted).toBe(true);
    const snapshot = await broker.readSnapshot<{
      endpoints: Record<string, { agentId: string; harness?: string; transport?: string }>;
    }>(harness.baseUrl);
    expect(Object.values(snapshot.endpoints)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: response.targetAgentId,
        harness: "claude",
        transport: "claude_stream_json",
      }),
    ]));
  }, 15_000);

  test("starts and invokes a Grok ACP cardless session for project routing", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "grok-acp-project");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {});
    const fakeBin = mkdtempSync(join(tmpdir(), "openscout-fake-grok-"));
    broker.temporaryDirectories.add(fakeBin);
    const fakeGrokPath = join(fakeBin, "grok");
    const fakeGrokLogPath = join(fakeBin, "events.log");
    writeFileSync(fakeGrokPath, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const logPath = process.env.OPENSCOUT_TEST_GROK_LOG;

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const message = JSON.parse(trimmed);
  const id = message.id;
  const method = message.method;
  const params = message.params ?? {};
  if (logPath) appendFileSync(logPath, method + ":" + String(params.sessionId ?? "") + "\\n");

  if (method === "initialize") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: false },
          sessionCapabilities: { close: {} }
        },
        agentInfo: { name: "grok-acp", title: "Grok ACP", version: "test" },
        authMethods: [{ id: "xai.api_key" }]
      }
    }));
    continue;
  }

  if (method === "authenticate") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
    continue;
  }

  if (method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "fake-grok-acp-session" } }));
    continue;
  }

  if (method === "session/set_model") {
    if (logPath) appendFileSync(logPath, "model:" + String(params.modelId ?? "") + "\\n");
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
    continue;
  }

  if (method === "session/prompt") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "grok-acp-ok" }
        }
      }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }));
    continue;
  }

  if (method === "session/close") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
    continue;
  }
}
`, "utf8");
    chmodSync(fakeGrokPath, 0o755);

    const harness = await broker.startBroker({
      controlHome,
      env: {
        HOME: controlHome,
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        SCOUT_XAI_API_KEY: "test-key",
        OPENSCOUT_TEST_GROK_LOG: fakeGrokLogPath,
      },
    });

    const response = await broker.postJson<{
      kind: string;
      accepted: boolean;
      targetAgentId?: string;
      flight?: { id: string; targetAgentId: string; state: string };
    }>(harness.baseUrl, "/v1/deliver", {
      id: "deliver-project-grok-acp",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "project_path",
        projectPath: projectRoot,
      },
      body: "Reply with exactly grok-acp-ok.",
      intent: "consult",
      execution: {
        harness: "grok-acp",
        model: "grok-4.5",
        session: "new",
      },
      ensureAwake: false,
      createdAt: Date.now(),
    });

    expect(response.kind).toBe("delivery");
    expect(response.accepted).toBe(true);
    expect(response.targetAgentId).toMatch(/^session-/);
    expect(response.flight?.targetAgentId).toBe(response.targetAgentId);

    const completed = await broker.waitFor(
      () => broker.readSnapshot<{
        endpoints: Record<string, {
        agentId: string;
        harness?: string;
        transport?: string;
        sessionId?: string;
          metadata?: Record<string, unknown>;
        }>;
        flights: Record<string, { state: string; summary?: string; metadata?: Record<string, unknown> }>;
      }>(harness.baseUrl),
      (snapshot) => Object.values(snapshot.endpoints).some((endpoint) =>
        endpoint.agentId === response.targetAgentId
        && endpoint.harness === "grok-acp"
        && endpoint.transport === "grok_acp"
        && endpoint.metadata?.pendingExternalSession === false
      ) && Boolean(response.flight?.id && snapshot.flights[response.flight.id]?.state === "completed"),
    );

    const endpoint = Object.values(completed.endpoints).find((candidate) =>
      candidate.agentId === response.targetAgentId
      && candidate.harness === "grok-acp"
      && candidate.transport === "grok_acp"
    );
    expect(endpoint).toEqual(expect.objectContaining({
      sessionId: response.targetAgentId,
      metadata: expect.objectContaining({
        cardless: true,
        pendingExternalSession: false,
        externalSessionId: "fake-grok-acp-session",
        adapterType: "grok-acp",
        model: "grok-4.5",
      }),
    }));

    const grokEvents = readFileSync(fakeGrokLogPath, "utf8");
    expect(grokEvents).toContain("session/set_model:fake-grok-acp-session\nmodel:grok-4.5");
    expect(grokEvents.indexOf("session/set_model:")).toBeLessThan(grokEvents.indexOf("session/prompt:"));

    expect(completed.flights[response.flight!.id]).toEqual(expect.objectContaining({
      state: "completed",
      output: expect.stringContaining("grok-acp-ok"),
      metadata: expect.objectContaining({
        dispatchAck: expect.objectContaining({
          transport: "grok_acp",
        }),
      }),
    }));
  }, 15_000);

  test("an Antigravity profile configures the native session before delivering the ask", async () => {
    const home = mkdtempSync(join(tmpdir(), "scout-agy-profile-"));
    const bin = join(home, ".local", "bin");
    const projectPath = join(home, "project");
    mkdirSync(bin, { recursive: true });
    mkdirSync(projectPath);
    // Report the settings actually received by the child, not the broker's intent.
    writeFileSync(join(bin, "agy"), `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const config = new Map();
let workspace;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  let result = {};
  if (method === "initialize") result = { protocolVersion: 1 };
  if (method === "session/new") {
    workspace = params.cwd;
    result = { sessionId: "native-agy" };
  }
  if (method === "session/set_config_option") {
    if (params.configId === "model") config.delete("thought_level");
    config.set(params.configId, params.value);
    result = { configOptions: Array.from(config, ([id, currentValue]) => ({ id, currentValue })) };
  }
  if (method === "session/prompt") send({ method: "session/update", params: { sessionId: params.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text",
      text: [workspace, config.get("model"), config.get("thought_level")].join(" ") } } } });
  send({ id, result: method === "session/prompt" ? { stopReason: "end_turn" } : result });
}
`, { mode: 0o700 });
    const { baseUrl } = await broker.startBroker({ controlHome: home, devInstance: true,
      env: { HOME: home, OPENSCOUT_CORE_AGENTS: "", OPENSCOUT_RUNTIME_CATALOG_URL: "http://127.0.0.1:1" } });
    const { flight } = await broker.postJson<{ flight: { id: string } }>(baseUrl, "/v1/deliver", {
      target: { kind: "runtime_profile", profile: "antigravity", projectPath, reasoningEffort: "high" },
      execution: { model: "gemini-4-neon" }, body: "Report the configured runtime.", intent: "consult",
    });
    const { flights, endpoints } = await broker.waitFor(
      () => broker.readSnapshot<RuntimeRegistrySnapshot>(baseUrl),
      value => ["completed", "failed"].includes(value.flights[flight.id]?.state),
    );
    expect(flights[flight.id]).toMatchObject({ state: "completed", output: `${projectPath} gemini-4-neon high` });
    expect(Object.values(endpoints).find(endpoint => endpoint.transport === "antigravity_acp")?.metadata).toMatchObject({
      externalSessionId: "native-agy", observedRuntime: { harness: "antigravity", model: "gemini-4-neon", reasoningEffort: "high" },
    });
  }, 15_000);

  test("starts and invokes a Kimi ACP cardless session for project routing", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "kimi-acp-project");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {});
    const fakeBin = mkdtempSync(join(tmpdir(), "openscout-fake-kimi-"));
    broker.temporaryDirectories.add(fakeBin);
    const fakeKimiPath = join(fakeBin, "kimi");
    writeFileSync(fakeKimiPath, `#!/usr/bin/env bun
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const message = JSON.parse(line);
  const { id, method } = message;
  const params = message.params ?? {};
  if (method === "initialize") {
    console.log(JSON.stringify({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { close: {} }, loadSession: true },
        agentInfo: { name: "Kimi Code CLI", version: "test" },
        authMethods: [{ id: "login" }]
      }
    }));
  } else if (method === "authenticate") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
  } else if (method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "fake-kimi-acp-session" } }));
  } else if (method === "session/prompt") {
    console.log(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "kimi-acp-ok" } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }));
  } else if (method === "session/close") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
  }
}
`, "utf8");
    chmodSync(fakeKimiPath, 0o755);

    const harness = await broker.startBroker({
      controlHome,
      env: {
        HOME: controlHome,
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
        KIMI_CLI_BIN: fakeKimiPath,
      },
    });

    const response = await broker.postJson<{
      accepted: boolean;
      targetAgentId?: string;
      flight?: { id: string; targetAgentId: string };
    }>(harness.baseUrl, "/v1/deliver", {
      id: "deliver-project-kimi-acp",
      caller: { actorId: "operator", nodeId: harness.nodeId },
      target: { kind: "project_path", projectPath: projectRoot },
      body: "Reply with exactly kimi-acp-ok.",
      intent: "consult",
      execution: { harness: "kimi", session: "new" },
      ensureAwake: false,
      createdAt: Date.now(),
    });

    expect(response.accepted).toBe(true);
    expect(response.targetAgentId).toMatch(/^session-/);
    const completed = await broker.waitFor(
      () => broker.readSnapshot<{
        endpoints: Record<string, {
          agentId: string;
          harness?: string;
          transport?: string;
          metadata?: Record<string, unknown>;
        }>;
        flights: Record<string, { state: string; output?: string; metadata?: Record<string, unknown> }>;
      }>(harness.baseUrl),
      (snapshot) => Object.values(snapshot.endpoints).some((endpoint) =>
        endpoint.agentId === response.targetAgentId
        && endpoint.harness === "kimi"
        && endpoint.transport === "kimi_acp"
        && endpoint.metadata?.pendingExternalSession === false
      ) && Boolean(response.flight?.id && snapshot.flights[response.flight.id]?.state === "completed"),
    );

    const endpoint = Object.values(completed.endpoints).find((candidate) =>
      candidate.agentId === response.targetAgentId && candidate.transport === "kimi_acp"
    );
    expect(endpoint?.metadata).toEqual(expect.objectContaining({
      cardless: true,
      pendingExternalSession: false,
      externalSessionId: "fake-kimi-acp-session",
      adapterType: "kimi-acp",
    }));
    expect(completed.flights[response.flight!.id]).toEqual(expect.objectContaining({
      state: "completed",
      output: expect.stringContaining("kimi-acp-ok"),
      metadata: expect.objectContaining({
        dispatchAck: expect.objectContaining({ transport: "kimi_acp" }),
      }),
    }));
  }, 15_000);

  test("starts a cardless project session instead of using a registered card when one-time was requested", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "fresh-route");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {
      "fresh-route": {
        agentId: "fresh-route",
        definitionId: "fresh-route",
        displayName: "Fresh Project",
        projectName: "Fresh Project",
        projectRoot,
        source: "manual",
        defaultHarness: "codex",
        runtime: {
          cwd: projectRoot,
          harness: "codex",
          transport: "codex_app_server",
          sessionId: "relay-fresh-route-codex",
          wakePolicy: "on_demand",
        },
        capabilities: ["chat", "invoke", "deliver"],
      },
    });

    const harness = await broker.startBroker({
      controlHome,
      env: {
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
      },
    });

    const response = await broker.postJson<{
      kind: string;
      accepted: boolean;
      targetAgentId?: string;
      receipt?: { targetAgentId?: string };
      flight?: { targetAgentId: string; state: string };
    }>(harness.baseUrl, "/v1/deliver", {
      id: "deliver-project-one-time-agent",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "project_path",
        projectPath: projectRoot,
      },
      body: "Review this project in fresh Codex context.",
      intent: "consult",
      execution: {
        harness: "codex",
        session: "new",
      },
      projectAgent: {
        persistence: "one_time",
      },
      ensureAwake: false,
      createdAt: Date.now(),
    });

    expect(response.kind).toBe("delivery");
    expect(response.accepted).toBe(true);
    expect(response.targetAgentId).toMatch(/^session-/);
    expect(response.receipt?.targetAgentId).toBe(response.targetAgentId);
    expect(response.flight?.targetAgentId).toBe(response.targetAgentId);
    expect(response.flight?.state).toBe("queued");

    const snapshot = await broker.readSnapshot<{
      agents: Record<string, unknown>;
      endpoints: Record<string, { agentId: string; metadata?: Record<string, unknown> }>;
    }>(harness.baseUrl);
    expect(snapshot.agents[response.targetAgentId!]).toBeUndefined();
    expect(snapshot.agents["fresh-route.test-node"]).toBeDefined();
    expect(Object.values(snapshot.endpoints)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: response.targetAgentId,
        metadata: expect.objectContaining({ cardless: true }),
      }),
    ]));
  }, 15_000);

  test("starts a cardless project session when existing project cards are ambiguous", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "ambiguous-project");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {
      "ambiguous-one": {
        agentId: "ambiguous-one",
        definitionId: "ambiguous-one",
        displayName: "Ambiguous One",
        projectName: "Ambiguous Project",
        projectRoot,
        source: "manual",
        defaultHarness: "codex",
        runtime: {
          cwd: projectRoot,
          harness: "codex",
          transport: "codex_app_server",
          sessionId: "relay-ambiguous-one-codex",
          wakePolicy: "on_demand",
        },
        capabilities: ["chat", "invoke", "deliver"],
      },
      "ambiguous-two": {
        agentId: "ambiguous-two",
        definitionId: "ambiguous-two",
        displayName: "Ambiguous Two",
        projectName: "Ambiguous Project",
        projectRoot,
        source: "manual",
        defaultHarness: "codex",
        runtime: {
          cwd: projectRoot,
          harness: "codex",
          transport: "codex_app_server",
          sessionId: "relay-ambiguous-two-codex",
          wakePolicy: "on_demand",
        },
        capabilities: ["chat", "invoke", "deliver"],
      },
    });

    const harness = await broker.startBroker({
      controlHome,
      env: {
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
      },
    });

    const response = await broker.postJson<{
      kind: string;
      accepted: boolean;
      targetAgentId?: string;
      receipt?: { targetAgentId?: string };
      flight?: { targetAgentId: string; state: string };
    }>(harness.baseUrl, "/v1/deliver", {
      id: "deliver-project-auto-card-ambiguous",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "project_path",
        projectPath: projectRoot,
      },
      body: "Review this project without choosing from existing sessions.",
      intent: "consult",
      execution: {
        harness: "codex",
        session: "new",
      },
      ensureAwake: false,
      createdAt: Date.now(),
    });

    expect(response.kind).toBe("delivery");
    expect(response.accepted).toBe(true);
    expect(response.targetAgentId).toMatch(/^session-/);
    expect(response.targetAgentId).not.toBe("ambiguous-one.test-node");
    expect(response.targetAgentId).not.toBe("ambiguous-two.test-node");
    expect(response.receipt?.targetAgentId).toBe(response.targetAgentId);
    expect(response.flight?.targetAgentId).toBe(response.targetAgentId);
    expect(response.flight?.state).toBe("queued");

    const snapshot = await broker.readSnapshot<{
      agents: Record<string, unknown>;
      endpoints: Record<string, { agentId: string; metadata?: Record<string, unknown> }>;
    }>(harness.baseUrl);
    expect(snapshot.agents[response.targetAgentId!]).toBeUndefined();
    expect(snapshot.agents["ambiguous-one.test-node"]).toBeDefined();
    expect(snapshot.agents["ambiguous-two.test-node"]).toBeDefined();
    expect(Object.values(snapshot.endpoints)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: response.targetAgentId,
        metadata: expect.objectContaining({ cardless: true }),
      }),
    ]));
  }, 15_000);

  test("refreshes registered local agents before resolving broker-owned delivery", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "openscout");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {});

    // Capability-only stubs: these tests queue work and never execute a harness.
    // Do not let a developer's installed binaries decide admission.
    const fakeBin = join(controlHome, "capability-bin");
    mkdirSync(fakeBin, { recursive: true });
    for (const name of ["codex", "claude", "tmux"]) {
      const path = join(fakeBin, name);
      writeFileSync(path, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    }
    const harness = await broker.startBroker({
      controlHome,
      env: {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        OPENSCOUT_CODEX_BIN: join(fakeBin, "codex"),
        CODEX_BIN: join(fakeBin, "codex"),
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
      },
    });

    await broker.postJson(harness.baseUrl, "/v1/deliver", {
      id: "deliver-prime-empty-registry-refresh",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "channel",
        channel: "shared",
      },
      body: "prime registry signature before refresh",
      intent: "tell",
      createdAt: Date.now(),
    });

    broker.writeRelayAgentRegistry(supportDirectory, {
      hudson: {
        agentId: "hudson",
        definitionId: "hudson",
        displayName: "Hudson",
        projectName: "OpenScout",
        projectRoot,
        source: "manual",
        defaultHarness: "codex",
        runtime: {
          cwd: projectRoot,
          harness: "codex",
          transport: "codex_app_server",
          sessionId: "relay-hudson-codex",
          wakePolicy: "on_demand",
        },
        capabilities: ["chat", "invoke", "deliver"],
      },
    });

    const response = await broker.postJson<{
      kind: string;
      accepted: boolean;
      targetAgentId?: string;
      receipt?: { targetAgentId?: string };
    }>(harness.baseUrl, "/v1/deliver", {
      id: "deliver-hudson-after-registry-change",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "agent_label",
        label: "@hudson",
      },
      body: "@hudson registry changed while the broker was already running",
      intent: "tell",
      createdAt: Date.now(),
    });

    expect(response.kind).toBe("delivery");
    expect(response.accepted).toBe(true);
    expect(response.targetAgentId).toBe("hudson.test-node");
    expect(response.receipt?.targetAgentId).toBe("hudson.test-node");
  }, 15_000);

  test("routes harness-qualified labels as target params, not exact sessions", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "hudson");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {
      hudson: {
        agentId: "hudson",
        definitionId: "hudson",
        displayName: "Hudson",
        projectName: "Hudson",
        projectRoot,
        source: "manual",
        defaultHarness: "claude",
        runtime: {
          cwd: projectRoot,
          harness: "claude",
          transport: "tmux",
          sessionId: "relay-hudson-claude",
          wakePolicy: "on_demand",
        },
        capabilities: ["chat", "invoke", "deliver"],
      },
    });

    // Capability-only stubs: these tests queue work and never execute a harness.
    // Do not let a developer's installed binaries decide admission.
    const fakeBin = join(controlHome, "capability-bin");
    mkdirSync(fakeBin, { recursive: true });
    for (const name of ["codex", "claude", "tmux"]) {
      const path = join(fakeBin, name);
      writeFileSync(path, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    }
    const harness = await broker.startBroker({
      controlHome,
      env: {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        OPENSCOUT_CODEX_BIN: join(fakeBin, "codex"),
        CODEX_BIN: join(fakeBin, "codex"),
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
      },
    });

    const response = await broker.postJson<{
      kind: string;
      accepted: boolean;
      targetAgentId?: string;
      flight?: { invocationId: string; targetAgentId: string };
      receipt?: { targetAgentId?: string };
    }>(harness.baseUrl, "/v1/deliver", {
      id: "deliver-hudson-codex-param",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "agent_label",
        label: "@hudson.harness:codex",
      },
      body: "Hudson should receive this through a Codex-constrained route.",
      intent: "consult",
      ensureAwake: false,
      createdAt: Date.now(),
    });

    expect(response.kind).toBe("delivery");
    expect(response.accepted).toBe(true);
    expect(response.targetAgentId).toBe("hudson.test-node");
    expect(response.receipt?.targetAgentId).toBe("hudson.test-node");

    const snapshot = await broker.readSnapshot<{
      invocations: Record<string, { execution?: { harness?: string } }>;
    }>(harness.baseUrl);
    const invocation = snapshot.invocations[response.flight!.invocationId];
    expect(invocation?.execution?.harness).toBe("codex");
  }, 15_000);

  test("reconciles queued flights when their local agent is archived as stale", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "openscout");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {});

    const harness = await broker.startBroker({
      controlHome,
      env: {
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
      },
    });

    await broker.postJson(harness.baseUrl, "/v1/deliver", {
      id: "deliver-prime-empty-registry",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "channel",
        channel: "shared",
      },
      body: "prime registry signature",
      intent: "tell",
      createdAt: Date.now(),
    });

    await broker.postJson(harness.baseUrl, "/v1/agents", {
      id: "hudson.main.mini",
      kind: "agent",
      definitionId: "hudson",
      nodeQualifier: "mini",
      workspaceQualifier: "main",
      selector: "@hudson.main.node:mini",
      defaultSelector: "@hudson",
      displayName: "Hudson",
      handle: "hudson",
      labels: ["relay", "project", "agent", "local-agent"],
      metadata: {
        source: "relay-agent-registry",
        projectRoot,
      },
      agentClass: "general",
      capabilities: ["chat", "invoke", "deliver"],
      wakePolicy: "on_demand",
      homeNodeId: harness.nodeId,
      authorityNodeId: harness.nodeId,
      advertiseScope: "local",
    });

    await broker.postJson(harness.baseUrl, "/v1/actors", { id: "operator", kind: "person", displayName: "Operator" });
    const accepted = await broker.seedQueuedInvocation(harness, {
      id: "inv-stale-race", requesterId: "operator", requesterNodeId: harness.nodeId,
      targetAgentId: "hudson.main.mini", task: "race before stale sync", action: "consult",
      ensureAwake: true, stream: false, createdAt: Date.now(),
    });

    expect(accepted.accepted).toBe(true);
    expect(accepted.flight?.targetAgentId).toBe("hudson.main.mini");
    const flightId = accepted.flight!.id;
    await broker.waitFor(
      () => broker.readSnapshot<{ flights: Record<string, { state: string }> }>(harness.baseUrl),
      (snapshot) => snapshot.flights[flightId]?.state === "queued",
    );

    broker.writeRelayAgentRegistry(supportDirectory, {
      hudson: {
        agentId: "hudson.test-node",
        definitionId: "hudson",
        displayName: "Hudson",
        projectName: "OpenScout",
        projectRoot,
        source: "manual",
        defaultHarness: "codex",
        runtime: {
          cwd: projectRoot,
          harness: "codex",
          transport: "codex_app_server",
          sessionId: "relay-hudson-codex",
          wakePolicy: "on_demand",
        },
        capabilities: ["chat", "invoke", "deliver"],
      },
    });

    await broker.postJson(harness.baseUrl, "/v1/deliver", {
      id: "deliver-trigger-stale-sync",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "channel",
        channel: "shared",
      },
      body: "trigger registry sync",
      intent: "tell",
      createdAt: Date.now(),
    });

    const reconciled = await broker.waitFor(
      () => broker.readSnapshot<{
        agents: Record<string, { metadata?: Record<string, unknown> }>;
        endpoints: Record<string, { agentId: string; metadata?: Record<string, unknown> }>;
        flights: Record<string, { state: string; error?: string; metadata?: Record<string, unknown> }>;
      }>(harness.baseUrl),
      (snapshot) => Boolean(
        snapshot.agents["hudson.test-node"]
        && snapshot.flights[flightId]?.state === "queued",
      ),
      { attempts: 120 },
    );

    expect(reconciled.agents["hudson.main.mini"]?.metadata?.staleLocalRegistration).not.toBe(true);
    expect(Object.values(reconciled.endpoints).some((endpoint) => (
      endpoint.agentId === "hudson.main.mini"
      && endpoint.metadata?.staleLocalRegistration === true
    ))).toBe(false);
    expect(reconciled.flights[flightId]).toMatchObject({
      state: "queued",
    });
    expect(reconciled.flights[flightId]?.metadata?.reconciledStaleFlight).not.toBe(true);
  }, 15_000);

  test("marks archived local registrations stale on the agent row", async () => {
    const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
    const supportDirectory = join(controlHome, "support");
    const projectRoot = join(controlHome, "projects", "talkie");
    mkdirSync(projectRoot, { recursive: true });
    broker.writeRelayAgentRegistry(supportDirectory, {
      talkie: {
        agentId: "talkie",
        definitionId: "talkie",
        displayName: "Talkie",
        projectName: "Talkie",
        projectRoot,
        source: "manual",
        defaultHarness: "codex",
        runtime: {
          cwd: projectRoot,
          harness: "codex",
          transport: "codex_app_server",
          sessionId: "relay-talkie-codex",
          wakePolicy: "on_demand",
        },
        capabilities: ["chat", "invoke", "deliver"],
      },
    });

    const harness = await broker.startBroker({
      controlHome,
      env: {
        OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory,
        OPENSCOUT_CORE_AGENTS: "",
        OPENSCOUT_LOCAL_AGENT_SYNC_INTERVAL_MS: "0",
        OPENSCOUT_NODE_QUALIFIER: "test-node",
      },
    });

    await broker.postJson(harness.baseUrl, "/v1/agents", {
      id: "talkie.test-node",
      kind: "agent",
      definitionId: "talkie",
      nodeQualifier: "test-node",
      selector: "@talkie.node:test-node",
      defaultSelector: "@talkie",
      displayName: "Talkie",
      handle: "talkie",
      labels: ["relay", "project", "agent", "local-agent"],
      metadata: {
        source: "relay-agent-registry",
        projectRoot,
      },
      agentClass: "general",
      capabilities: ["chat", "invoke", "deliver"],
      wakePolicy: "on_demand",
      homeNodeId: harness.nodeId,
      authorityNodeId: harness.nodeId,
      advertiseScope: "local",
    });
    await broker.postJson(harness.baseUrl, "/v1/endpoints", {
      id: "endpoint-talkie-old",
      agentId: "talkie.test-node",
      nodeId: harness.nodeId,
      harness: "codex",
      transport: "codex_app_server",
      state: "waiting",
      address: null,
      sessionId: "relay-talkie-codex",
      pane: null,
      cwd: projectRoot,
      projectRoot,
      metadata: {
        source: "relay-agent-registry",
        definitionId: "talkie",
        projectRoot,
      },
    });

    await Bun.sleep(5);
    broker.writeRelayAgentRegistry(supportDirectory, {});
    await broker.postJson(harness.baseUrl, "/v1/deliver", {
      id: "deliver-trigger-talkie-stale-sync",
      caller: {
        actorId: "operator",
        nodeId: harness.nodeId,
      },
      target: {
        kind: "channel",
        channel: "shared",
      },
      body: "trigger registry sync",
      intent: "tell",
      createdAt: Date.now(),
    });

    const snapshot = await broker.waitFor(
      () => broker.readSnapshot<{
        agents: Record<string, { metadata?: Record<string, unknown> }>;
        endpoints: Record<string, { state?: string; metadata?: Record<string, unknown> }>;
      }>(harness.baseUrl),
      (value) => value.agents["talkie.test-node"]?.metadata?.staleLocalRegistration === true,
    );

    expect(snapshot.agents["talkie.test-node"]?.metadata?.staleLocalRegistration).toBe(true);
    expect(snapshot.endpoints["endpoint-talkie-old"]?.state).toBe("offline");
    expect(snapshot.endpoints["endpoint-talkie-old"]?.metadata?.staleLocalRegistration).toBe(true);
  }, 15_000);
});
