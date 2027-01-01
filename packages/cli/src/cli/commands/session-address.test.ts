import { required } from "../errors.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AgentEndpoint } from "@openscout/protocol";
import { createRuntimeRegistrySnapshot } from "@openscout/runtime";

import {
  registerActiveScoutBrokerService,
  unregisterActiveScoutBrokerService,
} from "@openscout/runtime/client";
import { createScoutCommandContext } from "../context.ts";
import { runSessionCommand } from "./session.ts";

const BROKER_URL = "http://127.0.0.1:49998";
const PROJECT = "/tmp/session-address-project";
const CODEX_ID = "00000000-0000-7000-8000-00000000c0de";
const CLAUDE_ID = "00000000-0000-4000-8000-0000000c1a0d";

const CODEX_ENV = { CODEX_THREAD_ID: CODEX_ID };
const WORKER_ENV = {
  OPENSCOUT_AGENT: "session-worker",
  OPENSCOUT_HARNESS: "claude",
  CLAUDECODE: "1",
  CLAUDE_CODE_SESSION_ID: CLAUDE_ID,
};

type Payload = {
  scope: string; count: number; status?: string; note?: string; identity?: Record<string, string>;
  addresses: Array<{ address: string; actorId: string; harness: string; reachability: string }>;
  candidates?: Array<{ actorId: string; reachability: string }>;
};

let previousBrokerUrl: string | undefined;
beforeEach(() => {
  previousBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
  process.env.OPENSCOUT_BROKER_URL = BROKER_URL;
});
afterEach(() => {
  unregisterActiveScoutBrokerService(BROKER_URL);
  if (previousBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
  else process.env.OPENSCOUT_BROKER_URL = previousBrokerUrl;
});

function endpoint(agentId: string, overrides: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id: `endpoint.${agentId}`, agentId, nodeId: "node-1", harness: "claude", transport: "tmux", state: "idle",
    sessionId: agentId, projectRoot: PROJECT, cwd: PROJECT, ...overrides,
  } as AgentEndpoint;
}

async function address(
  env: NodeJS.ProcessEnv,
  endpoints: AgentEndpoint[],
  args: string[] = [],
  outputMode: "json" | "plain" = "json",
): Promise<string> {
  const node = (id: string, name: string) => ({ id, meshId: "mesh-1", name, advertiseScope: "mesh", registeredAt: 1 });
  registerActiveScoutBrokerService({
    baseUrl: BROKER_URL,
    readHealth: async () => ({ ok: true, nodeId: "node-1", meshId: "mesh-1", counts: null }),
    readNode: async () => node("node-1", "here"),
    readSnapshot: async () => createRuntimeRegistrySnapshot({
      nodes: { "node-1": node("node-1", "here"), "node-2": node("node-2", "elsewhere") },
      endpoints: Object.fromEntries(endpoints.map((item) => [item.id, item])),
    } as never),
    executeCommand: async () => { throw new Error("session address must not write"); },
  } as never);
  const lines: string[] = [];
  const context = createScoutCommandContext({
    cwd: PROJECT, env, outputMode, stdout: (line) => { lines.push(line); }, stderr() {}, isTty: false,
  });
  await runSessionCommand(context, ["address", ...args]);
  return lines.join("\n");
}

const self = async (env: NodeJS.ProcessEnv, endpoints: AgentEndpoint[]): Promise<Payload> =>
  JSON.parse(await address(env, endpoints)) as Payload;

describe("scout session address: this session", () => {
  const neighbour = endpoint("folder-agent", { metadata: { externalSessionId: "someone-else" } });

  test("a native session never inherits another session from its folder", async () => {
    const result = await self(CODEX_ENV, [neighbour]);
    expect(result).toMatchObject({
      scope: "self", status: "unregistered", count: 0, addresses: [], identity: { harness: "codex", sessionId: CODEX_ID },
    });
    expect(result.candidates).toBeUndefined();
    expect(result.note).toContain("session_attach_current");
    expect(result.note).toContain("pairing bridge");
    expect(result.note).toMatch(/\bsession_attach\b/u);
    expect(result.note).toContain("session_poll");
  });

  test("an attached native session gets its own address, including a polling mailbox", async () => {
    const thread = endpoint("codex-thread", {
      harness: "codex", transport: "codex_app_server", metadata: { externalSessionId: CODEX_ID, threadId: CODEX_ID },
    });
    const mailbox = endpoint("lead", {
      harness: "bridge", transport: "mcp_poll", state: "registered", sessionId: "mcp:lead",
      metadata: { externalSessionId: "mcp:lead", nativeSessionId: CODEX_ID },
    } as Partial<AgentEndpoint>);

    const attached = await self(CODEX_ENV, [neighbour, thread]);
    expect(attached).toMatchObject({ status: "resolved", count: 1 });
    expect(attached.addresses[0]).toMatchObject({ actorId: "codex-thread", reachability: "live" });
    expect(attached.addresses[0].address).toMatch(/^sess\.[0-9a-f]{20}@here$/u);
    expect((await self(CODEX_ENV, [neighbour, mailbox])).addresses.map((entry) => entry.actorId)).toEqual(["lead"]);
    expect((await self(CODEX_ENV, [mailbox, thread])).addresses.map((entry) => entry.actorId)).toEqual(["codex-thread"]);
  });

  test("an endpoint of another harness cannot be this session", async () => {
    const wrongHarness = endpoint("claude-copy", { metadata: { externalSessionId: CODEX_ID } });
    expect(await self(CODEX_ENV, [wrongHarness])).toMatchObject({ status: "unregistered", count: 0 });
  });

  test("a managed worker resolves to its own registration, not its relay copy", async () => {
    const worker = endpoint("session-worker", { metadata: { cardless: true, handle: "worker-1", externalSessionId: CLAUDE_ID } });
    const relayCopy = endpoint("session-worker.project.here", {
      sessionId: "session-worker", metadata: { agentName: "session-worker", observedSessionId: CLAUDE_ID },
    });
    const result = await self(WORKER_ENV, [relayCopy, worker]);
    expect(result).toMatchObject({ status: "resolved", count: 1 });
    expect(result.addresses[0].actorId).toBe("session-worker");
    expect((await self(WORKER_ENV, [relayCopy])).addresses[0].actorId).toBe("session-worker.project.here");
  });

  test("a managed worker resolves before its first turn records a harness id", async () => {
    const fresh = endpoint("session-worker", { metadata: { cardless: true, handle: "worker-1" } });
    expect(await self(WORKER_ENV, [fresh])).toMatchObject({
      status: "resolved", count: 1, addresses: [{ actorId: "session-worker" }],
    });
  });

  test("a session nested in a managed worker is not given the worker's address", async () => {
    const worker = endpoint("session-worker", { metadata: { cardless: true, handle: "worker-1", externalSessionId: "outer-claude" } });
    expect(await self(WORKER_ENV, [worker])).toMatchObject({
      status: "mismatch", count: 0, addresses: [], candidates: [{ actorId: "session-worker" }],
    });
  });

  test("a retired registration is reported, not returned", async () => {
    const retired = endpoint("session-worker", { state: "stopped", metadata: { externalSessionId: CLAUDE_ID } });
    expect(await self(WORKER_ENV, [retired])).toMatchObject({
      status: "unavailable", count: 0, addresses: [], candidates: [{ actorId: "session-worker", reachability: "unavailable" }],
    });
    const current = endpoint("session-new", { metadata: { externalSessionId: CLAUDE_ID, cardless: true, handle: "new" } });
    expect((await self(WORKER_ENV, [retired, current])).addresses.map((entry) => entry.actorId)).toEqual(["session-new"]);
  });

  test("two usable registrations of one session are ambiguous", async () => {
    const twin = (id: string) => endpoint(id, {
      harness: "codex", transport: "codex_app_server", metadata: { cardless: true, handle: id, externalSessionId: CODEX_ID },
    });
    const result = await self(CODEX_ENV, [twin("twin-a"), twin("twin-b")]);
    expect(result).toMatchObject({ status: "ambiguous", count: 0, addresses: [] });
    expect(required(result.candidates, "result.candidates").map((entry) => entry.actorId).sort()).toEqual(["twin-a", "twin-b"]);
  });

  test("the same agent id on another host is not this session", async () => {
    const remote = endpoint("session-worker", { nodeId: "node-2", metadata: { cardless: true, handle: "worker-1" } });
    expect(await self(WORKER_ENV, [remote])).toMatchObject({ status: "unregistered", count: 0 });
  });

  test("a shell with no session identity gets an explanation, not the folder's agent", async () => {
    expect(await self({}, [neighbour])).toMatchObject({ status: "unidentified", count: 0, addresses: [] });
  });

  test("plain output labels candidates and prints a resolved address alone", async () => {
    const worker = endpoint("session-worker", { metadata: { cardless: true, handle: "worker-1", externalSessionId: "outer-claude" } });
    const mismatch = await address(WORKER_ENV, [worker], [], "plain");
    expect(mismatch).toContain("Candidates, not proven to be this session:");
    expect(mismatch.startsWith("sess.")).toBe(false);
    const own = await address({ ...WORKER_ENV, CLAUDE_CODE_SESSION_ID: "outer-claude" }, [worker], [], "plain");
    expect(own).toMatch(/^sess\.[0-9a-f]{20}@here\s+live\s+claude\s+session-address-project$/u);
  });
});

describe("scout session address: explicit selectors", () => {
  test("a selector and --all ignore the caller's identity", async () => {
    const named = endpoint("folder-agent", { metadata: { externalSessionId: CLAUDE_ID } });
    const remote = endpoint("far-agent", { nodeId: "node-2" });
    const ended = endpoint("ended-agent", { state: "stopped" });
    const all = [named, remote, ended];
    for (const selector of ["folder-agent", CLAUDE_ID]) {
      const result = JSON.parse(await address(CODEX_ENV, all, [selector])) as Payload;
      expect(result).toMatchObject({ scope: "selector", count: 1, addresses: [{ actorId: "folder-agent" }] });
      expect(result.status).toBeUndefined();
      const roundTrip = JSON.parse(await address(CODEX_ENV, all, [result.addresses[0].address])) as Payload;
      expect(roundTrip.addresses).toEqual(result.addresses);
    }
    const ending = JSON.parse(await address(CODEX_ENV, all, ["ended-agent"])) as Payload;
    expect(ending.addresses).toMatchObject([{ actorId: "ended-agent", reachability: "unavailable" }]);
    const listed = JSON.parse(await address(CODEX_ENV, all, ["--all"])) as Payload;
    expect(listed.addresses.map((entry) => entry.actorId).sort()).toEqual(["far-agent", "folder-agent"]);
    const missing = JSON.parse(await address(CODEX_ENV, all, [CODEX_ID])) as Payload;
    expect(missing).toMatchObject({ scope: "selector", count: 0 });
    expect(missing.note).toContain("No attached session matches");
  });
});
