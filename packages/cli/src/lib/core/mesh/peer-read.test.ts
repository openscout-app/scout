import { required } from "../../shared/errors.ts";
import { describe, expect, test } from "bun:test";
import { SCOUT_NODE_STATE_CALLER_TIER_CAPABILITY, type MeshPeerReadAnswer, type NodeDefinition } from "@openscout/protocol";
import { isMeshPeerTrustError, type MeshPeerFetch } from "@openscout/runtime/mesh-peer-client";
import { loadScoutMeshOverview } from "./overview.ts";
import { createRelayedPeerFetch, wasReadByRuntime } from "./peer-read.ts";
import { isTimeoutError } from "./recent.ts";

const URL_A = "https://192.0.2.2:43110";
const answered = (body: unknown, status = 200): MeshPeerReadAnswer => ({ kind: "mesh-peer-read", outcome: "answered", status, body: JSON.stringify(body) });

function relay(answer: () => unknown, refused: "throw" | "direct" = "throw") {
  const seen = { relayed: [] as string[], direct: [] as string[], clients: 0 };
  const peerFetch = createRelayedPeerFetch(
    async (path) => { seen.relayed.push(path); return answer(); },
    (): MeshPeerFetch => { seen.clients += 1; return async (url, path) => { seen.direct.push(url + path); return Response.json({ from: "direct" }); }; },
    { refused },
  );
  return { peerFetch, seen };
}

describe("peer reads through the local runtime", () => {
  test("returns the peer's own status and body, and builds no client of its own", async () => {
    const { peerFetch, seen } = relay(() => answered({ detail: "peer abc is not enrolled" }, 401));
    const response = await peerFetch(URL_A, "/v1/mesh/node-state?agentId=a%20b");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ detail: "peer abc is not enrolled" });
    expect(wasReadByRuntime(response)).toBe(true);
    const sent = new URL(seen.relayed[0], "http://local");
    expect([sent.pathname, sent.searchParams.get("url"), sent.searchParams.get("path")])
      .toEqual(["/v1/mesh/peer-read", URL_A, "/v1/mesh/node-state?agentId=a%20b"]);
    expect(seen.clients).toBe(0);
  });

  test("an older runtime, or one that does not serve this caller, leaves the read to this process", async () => {
    for (const answer of [() => { throw new Error("HTTP 404"); }, () => undefined, () => ({ error: "local_only" })]) {
      const { peerFetch, seen } = relay(answer);
      const responses = await Promise.all([peerFetch(URL_A, "/v1/mesh/node-state"), peerFetch(URL_A, "/v1/mesh/observers")]);
      expect(responses.map(wasReadByRuntime)).toEqual([false, false]);
      expect(seen.direct).toEqual([`${URL_A}/v1/mesh/node-state`, `${URL_A}/v1/mesh/observers`]);
      expect(seen.clients).toBe(1);
    }
  });

  test("a refusal stays a trust error, and only a state read may look for itself", async () => {
    const refusal = () => ({ kind: "mesh-peer-read", outcome: "refused", message: "wrong key" });
    const ask = relay(refusal, "throw");
    const error = await ask.peerFetch(URL_A, "/v1/mesh/observers").catch((cause) => cause);
    expect(isMeshPeerTrustError(error)).toBe(true);
    expect(error.message).toBe("wrong key");
    expect(ask.seen.direct).toEqual([]);

    const state = relay(refusal, "direct");
    expect(wasReadByRuntime(await state.peerFetch(URL_A, "/v1/mesh/node-state"))).toBe(false);
    expect(state.seen.direct).toHaveLength(1);
  });

  test("a timeout and a dead peer are final: neither is read a second time", async () => {
    const late = relay(() => ({ kind: "mesh-peer-read", outcome: "timeout", message: "late" }));
    expect(isTimeoutError(await late.peerFetch(URL_A, "/v1/mesh/node-state").catch((cause) => cause))).toBe(true);
    const dead = relay(() => ({ kind: "mesh-peer-read", outcome: "failed", message: "peer connect timed out" }));
    await expect(dead.peerFetch(URL_A, "/v1/mesh/node-state")).rejects.toThrow("peer connect timed out");
    expect([...late.seen.direct, ...dead.seen.direct]).toEqual([]);
  });

  test("a caller that gave up does not start a direct read", async () => {
    const gone = new AbortController();
    const { peerFetch, seen } = relay(() => { gone.abort(new Error("gave up")); throw new Error("socket closed"); });
    await expect(peerFetch(URL_A, "/v1/mesh/node-state", { signal: gone.signal })).rejects.toThrow("gave up");
    expect(seen.direct).toEqual([]);
  });
});

describe("mesh overview through the local runtime", () => {
  const here = { id: "here", meshId: "mesh", name: "here" } as NodeDefinition;
  const peer = (id: string, capabilities: string[]) => ({ id, meshId: "mesh", name: id, brokerUrl: `https://${id}.example:43110`, lastSeenAt: Date.now(), capabilities }) as NodeDefinition;
  const state = (nodeId: string, extra: object = {}) => ({
    kind: "mesh-node-state", version: 1, nodeId, name: nodeId, hostName: null, meshId: "mesh", capabilities: [], observedAt: 1,
    workload: { total: 1, working: 0, available: 1, offline: 0, truncated: false }, roster: [],
    sessions: { total: 0, truncated: false, items: [] }, work: { total: 0, running: 0, truncated: false, items: [] }, ...extra,
  });

  async function overview(peers: NodeDefinition[], read: (nodeId: string, path: string) => MeshPeerReadAnswer | Promise<MeshPeerReadAnswer>, trusted: unknown = { peers: [], held: [] }) {
    const reads: string[] = [];
    const result = await loadScoutMeshOverview({}, {
      timeoutMs: 1_000,
      readLocal: async (raw) => {
        const url = new URL(raw, "http://local");
        if (url.pathname === "/v1/node") return here;
        if (url.pathname === "/v1/mesh/nodes") return Object.fromEntries(peers.map((node) => [node.id, node]));
        if (url.pathname === "/v1/trust/peers") return trusted;
        if (url.pathname === "/v1/mesh/node-state") return state("here");
        const node = required(peers.find((candidate) => candidate.brokerUrl === url.searchParams.get("url")), "peers");
        const path = required(url.searchParams.get("path"), "url");
        reads.push(`${node.id} ${path}`);
        return read(node.id, path);
      },
    });
    return { reads, machines: result.machines.filter((machine) => !machine.local) };
  }

  test("one read per machine tells both its state and that asks are allowed", async () => {
    const peers = ["a", "b", "c"].map((id) => peer(id, [SCOUT_NODE_STATE_CALLER_TIER_CAPABILITY]));
    // No read answers until all three have started, so a sequential fan-out would time out.
    let started = 0;
    const { promise: all, resolve: release } = Promise.withResolvers<void>();
    const { reads, machines } = await overview(peers, async (nodeId) => {
      if (++started === peers.length) release();
      await all;
      return answered(state(nodeId, { callerTier: "control" }));
    });
    expect(reads).toEqual(["a", "b", "c"].map((id) => `${id} /v1/mesh/node-state`));
    expect(machines.map((machine) => "ask" in machine && machine.ask)).toEqual([{ status: "ready" }, { status: "ready" }, { status: "ready" }]);
  });

  test("the row is the same whether the machine states the tier or is asked", async () => {
    const rows = await Promise.all([[SCOUT_NODE_STATE_CALLER_TIER_CAPABILITY], []].map(async (capabilities) =>
      overview([peer("a", capabilities)], (nodeId, path) => answered(path === "/v1/mesh/observers" ? {} : state(nodeId, capabilities.length ? { callerTier: "control" } : {})))));
    expect(rows[0].machines).toEqual(rows[1].machines);
    expect(rows.map((row) => row.reads.length)).toEqual([1, 2]);
  });

  test("anything short of a stated control tier is still checked", async () => {
    const refuse = answered({ detail: "grant tier observe does not satisfy control" }, 403);
    const capable = [peer("a", [SCOUT_NODE_STATE_CALLER_TIER_CAPABILITY])];
    for (const callerTier of ["observe", undefined]) {
      const { reads, machines } = await overview(capable, (nodeId, path) => path === "/v1/mesh/observers" ? refuse : answered(state(nodeId, { callerTier })));
      expect(reads).toEqual(["a /v1/mesh/node-state", "a /v1/mesh/observers"]);
      expect(machines[0]).toMatchObject({ reach: "answering", ask: { status: "blocked", cause: "it lets this machine read but not ask" } });
    }
    // This machine's own trust list is half of the answer, so without it nothing is claimed.
    const unknown = await overview(capable, (nodeId) => answered(state(nodeId, { callerTier: "control" })), {});
    expect(unknown.machines[0]).toMatchObject({ ask: { status: "untested" } });
  });
});
