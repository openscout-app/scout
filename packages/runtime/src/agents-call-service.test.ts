import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { AgentDefinition, AgentEndpoint, AgentState, NodeDefinition } from "@openscout/protocol";
import { AgentsCallService, type AgentsCallRegistry, type CallReceivedEvent } from "./agents-call-service.js";
import { OperationError } from "./operations/define-operation.js";
import { AGENTS_CALL_OPERATION } from "./operations/agents-call.js";

const LOCAL = "node-local";
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function agent(id: string, labels?: string[], metadata?: Record<string, unknown>): AgentDefinition {
  return {
    id, kind: "agent", displayName: id, definitionId: id, agentClass: "general", capabilities: [], wakePolicy: "on_demand",
    homeNodeId: LOCAL, authorityNodeId: LOCAL, advertiseScope: "local", ...(labels ? { labels } : {}), ...(metadata ? { metadata } : {}),
  } as AgentDefinition;
}
function endpoint(agentId: string, state: AgentState, extra: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return { id: `ep-${agentId}-${state}`, agentId, nodeId: LOCAL, harness: "claude", transport: "claude_stream_json", state,
    projectRoot: "/repos/scout", ...extra } as AgentEndpoint;
}

function fixture(options: { events?: boolean } = {}) {
  const db = new Database(":memory:");
  cleanup.push(() => db.close());
  let now = 1_800_000_000_000;
  const registry: { nodes: Record<string, NodeDefinition>; agents: Record<string, AgentDefinition>; endpoints: Record<string, AgentEndpoint> } = {
    nodes: {
      [LOCAL]: { id: LOCAL, meshId: "m", name: "mini", advertiseScope: "local" } as NodeDefinition,
      "node-peer": { id: "node-peer", meshId: "m", name: "studio", advertiseScope: "mesh" } as NodeDefinition,
    },
    agents: {},
    endpoints: {},
  };
  const add = (a: AgentDefinition, ...eps: AgentEndpoint[]) => {
    registry.agents[a.id] = a;
    for (const ep of eps) registry.endpoints[ep.id] = ep;
  };
  const events: CallReceivedEvent[] = [];
  let seq = 0;
  const service = new AgentsCallService({
    db, nodeId: LOCAL, operatorId: "operator",
    registry: () => registry as AgentsCallRegistry,
    emitCallReceived: options.events === false ? undefined : (event) => { events.push(event); },
    now: () => now,
    createId: () => `call-${++seq}`,
  });
  return { service, registry, add, events, db, advance: (ms: number) => { now += ms; } };
}

const input = (extra: Record<string, unknown>) => AGENTS_CALL_OPERATION.input.parse({ select: "*", body: "Which branch?", ...extra });

async function expectOperationError(promise: Promise<unknown>, code: string) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).code).toBe(code);
    return error as OperationError;
  }
  throw new Error(`expected OperationError ${code}`);
}

describe("AgentsCallService", () => {
  test("resolves a selector, skips unreachable candidates with reasons, and emits one event per validated agent", async () => {
    const f = fixture();
    f.add(agent("a-builder", ["team:studio"], { branch: "feat/x" }), endpoint("a-builder", "idle"));
    f.add(agent("b-reviewer", ["team:studio"]), endpoint("b-reviewer", "offline"));
    f.add(agent("c-remote", ["team:studio"]), endpoint("c-remote", "idle", { nodeId: "node-peer" }));
    f.add(agent("d-ghost", ["team:studio"]), endpoint("d-ghost", "idle", { nodeId: "node-unknown" }));
    f.add(agent("e-other", ["team:infra"]), endpoint("e-other", "idle"));
    f.add(agent("f-retired", ["team:studio"]), endpoint("f-retired", "superseded"));
    f.add(agent("g-caller", ["team:studio"]), endpoint("g-caller", "working"));
    // A live endpoint wins over a stale preferred one.
    f.add(agent("h-codex", ["team:studio"]), endpoint("h-codex", "stopped", { preferred: true }), endpoint("h-codex", "active", { harness: "codex" }));

    const call = await f.service.call(input({ select: "team:studio", from: "g-caller" }));
    expect(call.id).toBe("call-1");
    expect(call.state).toBe("open");
    expect(call.agents.map((a) => [a.agentId, a.state, a.reason ?? ""])).toEqual([
      ["a-builder", "pending", ""],
      ["b-reviewer", "skipped", "endpoint offline"],
      ["c-remote", "skipped", "remote host: direct delivery reaches agents on this host only"],
      ["d-ghost", "skipped", "unknown host node-unknown"],
      ["g-caller", "skipped", "caller: the calling agent is not sent its own call"],
      ["h-codex", "pending", ""],
    ]);
    expect(call.summary).toEqual({ matched: 6, pending: 2, replied: 0, silent: 0, skipped: 4 });
    expect(call.agents[0]).toMatchObject({ host: "mini", harness: "claude", project: "scout" });
    expect(call.agents[0]!.labels).toContain("branch:feat/x");
    expect(call.agents[5]!.harness).toBe("codex");
    expect(f.events.map((e) => e.agentId)).toEqual(["a-builder", "h-codex"]);
    expect(f.events[0]).toMatchObject({ callId: "call-1", select: "team:studio", body: "Which branch?" });
    expect(f.events[0]!.replyWith).toContain("agents_call_reply");

    // Built-in labels select too.
    const byHost = await f.service.call(input({ select: "host:studio", dryRun: true }));
    expect(byHost.agents.map((a) => a.agentId)).toEqual(["c-remote"]);
    // One host label, the node name; the node id still matches.
    expect(byHost.agents[0]!.labels.filter((l) => l.startsWith("host:"))).toEqual(["host:studio"]);
    const byNodeId = await f.service.call(input({ select: "host:node-peer", dryRun: true }));
    expect(byNodeId.agents.map((a) => a.agentId)).toEqual(["c-remote"]);
    // A node with no name is labelled by its id.
    expect(call.agents.find((a) => a.agentId === "d-ghost")!.labels).toContain("host:node-unknown");
  });

  test("dryRun resolves without sending or storing; over-limit selectors are refused", async () => {
    const f = fixture();
    for (const id of ["a", "b", "c"]) f.add(agent(id), endpoint(id, "idle"));
    const dry = await f.service.call(input({ dryRun: true }));
    expect(dry.dryRun).toBe(true);
    expect(dry.summary.matched).toBe(3);
    expect(dry.agents.every((a) => a.state === "pending" && a.deliveredAt === undefined)).toBe(true);
    expect(f.events).toHaveLength(0);
    expect(await f.service.status({ reconcile: false, limit: 20 })).toEqual({ calls: [] });

    const refused = await expectOperationError(f.service.call(input({ limit: 2 })), "selector_too_broad");
    expect(refused.status).toBe(422);
    expect(f.events).toHaveLength(0);
    await expectOperationError(f.service.call(input({ select: "host:" })), "invalid_selector");
    await expectOperationError(f.service.call(input({ via: "board" })), "via_not_available");
  });

  test("without MCP events a call can only be a dry run", async () => {
    const f = fixture({ events: false });
    f.add(agent("a"), endpoint("a", "idle"));
    await expectOperationError(f.service.call(input({})), "call_events_unavailable");
    expect((await f.service.call(input({ dryRun: true }))).summary.matched).toBe(1);
  });

  test("first reply is the answer, later ones are follow-ups, the window marks the rest silent", async () => {
    const f = fixture();
    for (const id of ["a", "b", "c"]) f.add(agent(id), endpoint(id, "idle"));
    f.add(agent("z"), endpoint("z", "offline"));
    const call = await f.service.call(input({ window: 60 }));

    f.advance(5_000);
    const first = await f.service.reply({ id: call.id, text: "On main.", agentId: "a" });
    expect(first.agents[0]).toMatchObject({ state: "replied", reply: "On main.", repliedAt: call.createdAt + 5_000 });
    f.advance(1_000);
    const again = await f.service.reply({ id: call.id, text: "Pushed now.", agentId: "a" });
    expect(again.agents[0]!.reply).toBe("On main.");
    expect(again.agents[0]!.followUps).toEqual([{ text: "Pushed now.", at: call.createdAt + 6_000 }]);

    await expectOperationError(f.service.reply({ id: call.id, text: "hi" }), "replying_agent_required");
    await expectOperationError(f.service.reply({ id: call.id, text: "hi", agentId: "stranger" }), "not_called");
    await expectOperationError(f.service.reply({ id: call.id, text: "hi", agentId: "z" }), "not_called");
    await expectOperationError(f.service.reply({ id: "call-missing", text: "hi", agentId: "a" }), "call_not_found");

    await f.service.reply({ id: call.id, text: "Feature branch.", agentId: "b" });
    f.advance(60_000);
    const status = await f.service.status({ id: call.id, reconcile: true, limit: 20 });
    if (!("id" in status)) throw new Error("status with an id returns the call record");
    expect(status.state).toBe("closed");
    expect(status.summary).toEqual({ matched: 4, pending: 0, replied: 2, silent: 1, skipped: 1 });
    expect(status.agents.find((a) => a.agentId === "c")!.state).toBe("silent");
    expect(status).not.toHaveProperty("call");
    await expectOperationError(f.service.reply({ id: call.id, text: "late", agentId: "c" }), "call_closed");

    const listed = await f.service.status({ reconcile: false, limit: 20 });
    if (!("calls" in listed)) throw new Error("status without an id lists calls");
    expect(listed.calls.map((c) => c.id)).toEqual([call.id]);
  });

  test("a call that reaches nobody closes at once", async () => {
    const f = fixture();
    f.add(agent("z"), endpoint("z", "offline"));
    const call = await f.service.call(input({}));
    expect(call.state).toBe("closed");
    expect(call.summary).toMatchObject({ matched: 1, skipped: 1 });
  });
});
