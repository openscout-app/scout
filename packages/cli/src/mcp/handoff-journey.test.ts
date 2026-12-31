import { required } from "../lib/shared/errors.ts";
/**
 * The whole handoff on real parts: the built card page, shared MCP tools
 * across chats, and a runtime process with its own state and port. Only
 * the MCP Apps host is a stand-in. The recipients are test agents that take a
 * delivery and never answer it, so nothing here reaches a real session.
 */
import { CHECKPOINT_SCHEMA } from "@openscout/protocol";
import { setBrokerRequestEnvResolver, setUnsignedOperatorClaimPolicy } from "@openscout/runtime/client";
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { runExecuteCommand } from "../cli/commands/execute.ts";
import { createScoutCommandContext } from "../cli/context.ts";
import { openCardPage } from "./apps/test-helpers/card-page.ts";
import { createSharedScoutTools, type SharedScoutTools } from "./transport/shared-tools.ts";

// Runtime tests have their own TypeScript boundary, so this fixture is imported dynamically.
const { createBrokerDaemonTestHarness } = await import(resolve(import.meta.dir, "../../../runtime/src/test-helpers/broker-daemon-harness.test.ts"));
const broker = createBrokerDaemonTestHarness();

/** Each connection has its own identity but uses the very same MCP handlers. */
async function chat(tools: SharedScoutTools, agent: string, env: NodeJS.ProcessEnv) {
  const lifetime = new AbortController();
  const server = tools.connect({
    currentDirectory: "/tmp", env,
    scope: { lifetime: lifetime.signal, flights: new Set(), notify: async () => {} },
  });
  const client = new Client({ name: agent, version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as unknown as Promise<{ isError?: boolean; content: { text: string }[]; structuredContent: { claim: { leaseGeneration: number }; checkpoint: { id: string }; senderId: string; result: { leaseGeneration: number }; handoff: unknown } }>;
  return {
    call,
    openCard: async (workId?: string) => {
      const page = await openCardPage("handoff.html", { callTool: ({ name, arguments: args }) => call(name, args) });
      await page.result(await call("task_handoff", workId ? { workId } : {}));
      await page.settle(100);
      return page;
    },
    close: async () => { lifetime.abort(); await client.close(); await server.close(); },
  };
}

test("a user hands work on from the card, and the lead moves when the other agent accepts", async () => {
  const h = await broker.startBroker({ startupTimeoutMs: 20_000 });
  await broker.seedBasicConversation(h);
  const base = (await broker.readSnapshot(h.baseUrl)).agents.fabric;
  await broker.postJson(h.baseUrl, "/v1/agents", { ...base, id: "quill", definitionId: "quill", displayName: "Quill", handle: "quill" });
  for (const id of ["fabric", "quill"]) await broker.seedHangingReceiver(h, id);
  // A Scout-launched recipient has a session actor and no AgentDefinition.
  // Replace only its transport with the fixture's local receiver.
  const marker = "session-harper";
  await broker.postJson(h.baseUrl, "/v1/actors", { id: marker, kind: "session", displayName: "Harper", handle: "harper" });
  await broker.postJson(h.baseUrl, "/v1/endpoints", {
    id: "endpoint-harper", agentId: marker, sessionId: marker, nodeId: h.nodeId, harness: "codex", state: "active",
    transport: "http", address: broker.startHangingPeerServer() + "/a2a",
    metadata: { source: "scout-cardless-session", cardless: true, handle: "harper", externalSessionId: "native-thread" },
  });
  await broker.postJson(h.baseUrl, "/v1/collaboration/records", {
    id: "work-journey", kind: "work_item", title: "Ship the parser", createdById: "fabric", ownerId: "fabric", nextMoveOwnerId: "fabric",
    state: "open", acceptanceState: "none", createdAt: 1, updatedAt: 1,
  });
  const asks = async () => (Object.values((await broker.readSnapshot(h.baseUrl)).invocations ?? {}) as Array<{ targetAgentId: string; task: string }>)
    .filter((invocation) => invocation.targetAgentId !== "fabric");

  const env = { OPENSCOUT_BROKER_URL: h.baseUrl, OPENSCOUT_BROKER_SOCKET_PATH: resolve(h.controlHome, "broker.sock"), OPENSCOUT_MCP_PROFILE: "lean,tasks" };
  const tools = createSharedScoutTools(env);
  const fabric = await chat(tools, "fabric", { ...env, OPENSCOUT_AGENT: "fabric", CODEX_THREAD_ID: "author-thread" });
  const author = await chat(tools, "author", { ...env, CODEX_THREAD_ID: "author-thread" });
  // The recipient's connection knows only the native thread, never the Scout actor id.
  const harper = await chat(tools, "harper", { ...env, CODEX_THREAD_ID: "native-thread" });
  const quill = await chat(tools, "quill", { ...env, OPENSCOUT_AGENT: "quill", CODEX_THREAD_ID: "native-thread" });
  const pages: Array<{ close(): void }> = [];
  try {
    const claimed = await fabric.call("task_claim", { workId: "work-journey" });
    const head = "a".repeat(40);
    // The same author publishes from a different folder without a pinned agent.
    const published = await author.call("task_checkpoint", {
      currentDirectory: "/tmp/other",
      workId: "work-journey", leaseGeneration: claimed.structuredContent.claim.leaseGeneration, summary: "Lexer done", headCommit: head, contextPaths: ["src/lexer.ts"],
      verification: {
        schema: CHECKPOINT_SCHEMA, createdAt: 100, assets: [], source: null, note: null, missing: ["base_unknown"],
        subject: { vcs: "git", objectFormat: "sha1", head, base: null, remotes: [], branch: "topic", dirty: false },
        checks: [{ command: "bun test", cwd: ".", exitCode: 0, revision: head, evidence: "observed", durationMs: 10 }],
      },
    });
    expect(published.isError ? published.content : null).toBeNull();
    expect(published.structuredContent.senderId).toBe("fabric");

    const card = await fabric.openCard();
    pages.push(card);
    expect(card.text()).toContain("Fabric has the lead");
    expect(card.text()).toContain("1 of 1 checks passed at aaaaaaa.");
    expect(await asks()).toEqual([]);

    await card.set("to:" + marker, {});
    await card.set("note", { value: "Mind the lexer" }, "input");
    await card.press("hand");
    await card.settle(400);
    expect(card.text()).toContain("Fabric has the lead Offered to Harper just now");
    expect(card.text()).toContain("Sent to Harper");

    // Exactly one ask, holding what the card showed. It names the call that accepts.
    const [ask, ...rest] = await asks();
    expect(rest).toEqual([]);
    expect(ask).toMatchObject({
      targetAgentId: marker, targetNodeId: h.nodeId, ensureAwake: false,
      execution: { session: "existing", targetSessionId: expect.stringMatching(/^sess\./), harness: "codex" },
    });
    for (const line of ["Where it stands: Lexer done", "Checks: 1 of 1 checks passed", "Files to read: src/lexer.ts", "Note: Mind the lexer"]) expect(ask.task).toContain(line);
    const accept = JSON.parse(required(required(ask, "ask").task.match(/execute\((\{"op":"handoff\.accept".*?\}\})\)/u), "ask")[1]);

    const firstId = published.structuredContent.checkpoint.id;
    expect(ask.task).toContain(`checkpoint_review({"workId":"work-journey","checkpointId":"${firstId}"})`);
    // The lead publishes later progress. Inspecting the offer must still read the exact original result.
    const update = await fabric.call("task_checkpoint", {
      workId: "work-journey", leaseGeneration: claimed.structuredContent.claim.leaseGeneration,
      summary: "Parser in progress", headCommit: "b".repeat(40), expectedHeadCommit: head,
    });
    expect(update.isError ? update.content : null).toBeNull();
    const seen = await harper.openCard();
    pages.push(seen);
    expect(seen.text()).toContain("Offered to this chat just now");
    expect(seen.text()).toContain("Inspect checks");
    expect(seen.calls.some(call => call.name === "checkpoint_review")).toBe(false);
    await seen.fire("click", { dataset: { h: "proof" } });
    for (let tries = 0; tries < 50 && !seen.text().includes("Earlier results"); tries++) await seen.settle(40);
    expect(seen.calls.filter(call => call.name === "checkpoint_review")).toEqual([
      { name: "checkpoint_review", arguments: { workId: "work-journey", checkpointId: firstId } },
    ]);
    expect(seen.text()).toContain("Earlier results");
    expect(seen.text()).toContain("bun test");
    expect(seen.text()).toContain("Exit 0");
    expect(seen.messages).toEqual([]);
    expect(await asks()).toHaveLength(1);
    expect(await quill.call("execute", accept)).toMatchObject({ isError: true });
    expect((await harper.call("execute", { ...accept, dryRun: true })).structuredContent).toMatchObject({ preview: { allowed: true } });
    const output: string[] = [];
    const command = createScoutCommandContext({
      cwd: "/tmp", env: { ...env, CODEX_THREAD_ID: "native-thread" }, stdout: line => output.push(line), outputMode: "json",
    });
    await runExecuteCommand(command, [accept.op, JSON.stringify(accept.args), "--dry-run"], { resolveBrokerUrl: () => h.baseUrl });
    expect(JSON.parse(output.join(""))).toMatchObject({ preview: { allowed: true } });
    const accepted = await harper.call("execute", accept);
    expect(accepted.structuredContent).toMatchObject({ result: { status: "accepted", lead: { id: marker }, leaseGeneration: 2 } });
    expect((await harper.call("execute", accept)).structuredContent).toMatchObject({ result: { replayed: true } });

    expect((await broker.readSnapshot(h.baseUrl)).agents[marker]).toBeUndefined();
    const progress = await harper.call("task_checkpoint", {
      workId: "work-journey", leaseGeneration: accepted.structuredContent.result.leaseGeneration, summary: "Parser ready",
    });
    expect(progress.structuredContent).toMatchObject({ senderId: marker, checkpoint: { summary: "Parser ready" } });
    await card.wake();
    await card.settle(300);
    expect(card.text()).toContain("Harper has the lead Took over from Fabric just now");
    expect(card.html()).not.toContain('data-act="hand"');
    // The former lead is out, by the card and by its old claim.
    expect((await fabric.call("task_checkpoint", { workId: "work-journey", leaseGeneration: claimed.structuredContent.claim.leaseGeneration, summary: "Late" })).isError).toBe(true);

    // Harper offers it on and takes it back. A late accept is refused.
    const next = await harper.openCard("work-journey");
    pages.push(next);
    expect(next.text()).toContain("Sent to Harper");
    await next.press("again");
    await next.set("to:quill", {});
    await next.set("item:verification:" + firstId, { checked: false });
    expect(next.text()).not.toContain("Inspect checks");
    await next.press("hand");
    await next.settle(400);
    const following = required((await asks()).find((entry) => entry.targetAgentId === "quill"), "asks");
    expect(following.task).not.toContain("checkpoint_review");
    expect(following.task).not.toContain("1 of 1 checks passed");
    const late = JSON.parse(required(following.task.match(/execute\((\{"op":"handoff\.accept".*?\}\})\)/u), "following")[1]);
    await next.press("back");
    await next.settle(200);
    expect(next.text()).toContain("The offer to Quill was taken back just now.");
    expect((await quill.call("execute", late)).content[0].text).toContain("already withdrawn");
    expect((await quill.call("task_handoff", { workId: "work-journey" })).structuredContent.handoff).toMatchObject({ lead: { id: marker }, passes: 1 });
  } finally {
    for (const page of pages) page.close();
    await Promise.all([fabric.close(), author.close(), harper.close(), quill.close()]);
    setBrokerRequestEnvResolver(null);
    setUnsignedOperatorClaimPolicy(undefined);
  }
}, 30_000);
