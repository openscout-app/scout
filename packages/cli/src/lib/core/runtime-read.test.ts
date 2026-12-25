import { afterEach, expect, test } from "bun:test";
import { OBSERVED_SESSION_BRIEF_SCHEMA } from "@openscout/protocol";
import { readObservedSessionBrief } from "./runtime-read.ts";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); });

const SESSION = "11111111-2222-4333-8444-555555555555";

/** A runtime that knows one local node and one peer, and records the paths it was asked for. */
function runtime(localNodeId: string) {
  const state = { localNodeId, briefStatus: 200, paths: [] as string[] };
  const node = (id: string) => ({ id, name: id, meshId: "test", advertiseScope: "local", registeredAt: 1 });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      state.paths.push(url.pathname);
      if (url.pathname === "/v1/node") return Response.json(node(state.localNodeId));
      if (url.pathname === "/v1/mesh/nodes") return Response.json({ [state.localNodeId]: node(state.localNodeId) });
      if (state.briefStatus !== 200) return Response.json({ error: "session_not_observed" }, { status: state.briefStatus });
      return Response.json({
        schema: OBSERVED_SESSION_BRIEF_SCHEMA,
        identity: { nodeId: state.localNodeId, harness: "claude", nativeSessionId: SESSION },
      });
    },
  });
  servers.push(server);
  const context = { env: { OPENSCOUT_BROKER_URL: `http://127.0.0.1:${server.port}` } };
  const peek = (nodeId: string) => {
    state.paths.length = 0;
    return readObservedSessionBrief(context, { ref: `${nodeId}/claude/${SESSION}` });
  };
  return { state, peek };
}

const INVENTORY = ["/v1/mesh/nodes", "/v1/node"];
const BRIEF = "/v1/observed-sessions/brief";

test("a peek at this machine looks the node up once, then reads only the brief", async () => {
  const { state, peek } = runtime("node-a");
  expect((await peek("node-a")).identity.nodeId).toBe("node-a");
  expect([...state.paths].sort()).toEqual([...INVENTORY, BRIEF]);

  expect((await peek("node-a")).identity.nodeId).toBe("node-a");
  expect(state.paths).toEqual([BRIEF]);
});

test("a failed local read looks the node up again and keeps the runtime's own error", async () => {
  const { state, peek } = runtime("node-a");
  await peek("node-a");

  state.briefStatus = 404;
  await expect(peek("node-a")).rejects.toThrow("HTTP 404 session_not_observed");
  expect([...state.paths].sort()).toEqual([...INVENTORY, BRIEF]);
});

test("a runtime that restarts as another node is recognised on the next peek", async () => {
  const { state, peek } = runtime("node-a");
  await peek("node-a");

  state.localNodeId = "node-b";
  await expect(peek("node-a")).rejects.toThrow("session_brief_identity_mismatch");
  expect((await peek("node-b")).identity.nodeId).toBe("node-b");
  expect(state.paths).toEqual([BRIEF]);
});
