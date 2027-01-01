import { expect, onTestFinished, test } from "bun:test";
import { join } from "node:path";
import { testTempDir } from "../../../../runtime/src/test-support/temp-directory.ts";

import { deliverDirectSessionInput } from "./session.ts";

const session = "session-direct-send";
const native = "0d4b8f7e-1c2a-4e3b-9f5d-6a7b8c9d0e1f";
const nodeId = "node-direct-send";
const endpoint = {
  id: "managed-worker", agentId: session, nodeId, harness: "claude", transport: "tmux",
  state: "active", sessionId: session, pane: "%17",
  metadata: { cardless: true, tmuxSession: session, externalSessionId: native },
};

/** Use a private runtime socket so a managed caller never needs a loopback TCP exception. */
function startBroker(): { url: string; requests: string[] } {
  const requests: string[] = [];
  const socket = join(testTempDir("direct-"), "r.sock");
  const server = Bun.serve({
    unix: socket,
    fetch(request) {
      const url = new URL(request.url);
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/v1/spine/head") return Response.json({ nodeId, seq: 1, storeEpoch: "test:1" });
      if (url.pathname === "/v1/spine/endpoint") return Response.json({ items: [endpoint], hasMore: false });
      if (url.pathname === "/v1/spine/flight" && url.searchParams.has("state")) return Response.json({ items: [], hasMore: false });
      return Response.json({ error: "unexpected read" }, { status: 500 });
    },
  });
  const prior = { OPENSCOUT_BROKER_PORT: process.env.OPENSCOUT_BROKER_PORT, OPENSCOUT_BROKER_SOCKET_PATH: process.env.OPENSCOUT_BROKER_SOCKET_PATH };
  onTestFinished(() => {
    server.stop(true);
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.OPENSCOUT_BROKER_PORT = "9";
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = socket;
  return { url: "http://127.0.0.1:9", requests };
}

function probes(prompts: string[]) {
  return {
    order: [],
    findHerdrPane: async () => null,
    findClaudeRecord: async () => null,
    codexThreadPids: async () => [],
    codexHeldByApp: async () => false,
    scoutLaunchedTmuxSessions: async () => new Set([session]),
    managedTmuxPane: async () => ({ target: "%17", socketPath: "/tmp/scout-test-tmux.sock" }),
    readTmuxTail: async () => "❯ \n",
    promptTmux: async (target: string) => { prompts.push(target); },
  };
}

test("direct input reads endpoints and active flights, never the full snapshot", async () => {
  const broker = startBroker();
  const prompts: string[] = [];
  const result = await deliverDirectSessionInput({}, { sessionId: native, harness: "claude", body: "Hi" }, broker.url, probes(prompts));
  expect(result).toMatchObject({ ok: true, via: "tmux" });
  expect(prompts).toEqual(["%17"]);
  const reads = broker.requests.map(path => new URL(path, broker.url));
  expect(reads.map(url => url.pathname).sort()).toEqual(["/v1/spine/endpoint", ...Array(4).fill("/v1/spine/flight"), "/v1/spine/head"]);
  expect(reads.filter(url => url.pathname === "/v1/spine/flight").map(url => url.searchParams.get("state")).sort())
    .toEqual(["queued", "running", "waiting", "waking"]);
});

test("direct input refuses the caller's own pane on the caller's tmux server", async () => {
  const broker = startBroker();
  const prompts: string[] = [];
  const input = { sessionId: native, harness: "claude", body: "Hi" };
  const own = { TMUX: "/tmp/scout-test-tmux.sock,4242,0", TMUX_PANE: "%17" };
  expect(await deliverDirectSessionInput(own, input, broker.url, probes(prompts))).toEqual({ ok: false, code: "not_live" });
  // %17 on another tmux server is a different pane.
  const elsewhere = { TMUX: "/tmp/scout-other-tmux.sock,4242,0", TMUX_PANE: "%17" };
  expect(await deliverDirectSessionInput(elsewhere, input, broker.url, probes(prompts))).toMatchObject({ ok: true });
  expect(prompts).toEqual(["%17"]);
});
