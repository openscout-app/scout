import { describe, expect, test } from "bun:test";
import type { NodeDefinition, TrustedPeerRecord } from "@openscout/protocol";
import { CONTROL_PROBE_PATH } from "./access.ts";
import { PeerTlsPinError } from "@openscout/runtime/mesh-peer-client";
import { readMeshPeerJson } from "./recent.ts";
import { loadScoutMeshOverview, renderScoutMeshOverviewLines } from "./overview.ts";

const here = { id: "here", meshId: "m", name: "here", brokerUrl: "http://here:43110" } as NodeDefinition;
const peer = { id: "peer", meshId: "m", name: "peer", brokerUrl: "https://peer:43110" } as NodeDefinition;
const key = (id: string) => ({ nodeId: peer.id, keyId: id.repeat(64), tlsSpkiFingerprint: id.repeat(64) }) as TrustedPeerRecord;
const state = (node: NodeDefinition) => ({
  kind: "mesh-node-state", version: 1, nodeId: node.id, name: node.name, hostName: null, meshId: "m",
  capabilities: [], observedAt: 1, workload: { total: 0, working: 0, available: 0, offline: 0, truncated: false },
  roster: [], sessions: { total: 0, truncated: false, items: [] }, work: { total: 0, running: 0, truncated: false, items: [] },
});
const refuse = (status: number, detail: string) => () => Response.json({ error: "x", detail }, { status });

async function row(input: {
  peers?: TrustedPeerRecord[] | Error;
  read?: () => Response;
  control?: () => Response | Promise<Response>;
}) {
  const calls: string[] = [];
  const overview = await loadScoutMeshOverview({}, {
    timeoutMs: 100,
    readLocal: async (path) => {
      if (path === "/v1/node") return here;
      if (path === "/v1/mesh/nodes") return { peer };
      if (path === "/v1/trust/peers") {
        if (input.peers instanceof Error) throw input.peers;
        return { peers: input.peers ?? [key("a")] };
      }
      return state(here);
    },
    peerFetch: async (_url, path) => {
      calls.push(path);
      if (path === CONTROL_PROBE_PATH) return await (input.control ?? (() => Response.json({})))();
      return (input.read ?? (() => Response.json(state(peer))))();
    },
  });
  return { machine: overview.machines.find((machine) => !machine.local)!, text: renderScoutMeshOverviewLines(overview)[1]!, calls };
}

describe("mesh access", () => {
  test("a machine that lets a control read through can be asked", async () => {
    expect((await row({})).machine).toMatchObject({ reach: "answering", ask: { status: "ready" } });
  });

  test("two trusted keys for one machine block asks though it answers reads", async () => {
    const { machine, text, calls } = await row({ peers: [key("a"), key("b")] });
    expect(machine).toMatchObject({ reach: "answering", ask: { status: "blocked", fixOn: "this machine" } });
    expect(text).toContain("can't ask (this machine trusts conflicting keys");
    expect(calls).not.toContain(CONTROL_PROBE_PATH);
  });

  test("one key granted twice with the same pin is not a conflict", async () => {
    expect((await row({ peers: [key("a"), key("a")] })).machine).toMatchObject({ ask: { status: "ready" } });
  });

  test("an observe grant reads but cannot ask, and the fix is there", async () => {
    const { machine, text } = await row({ control: refuse(403, "grant tier observe does not satisfy control route") });
    expect(machine).toMatchObject({ ask: { status: "blocked", fixOn: "that machine" } });
    expect(text).toContain("on that machine");
  });

  test("an older machine without the control route is untested, never blocked", async () => {
    for (const control of [refuse(403, "route is local-only"), refuse(404, "not found"), refuse(503, "observers_unavailable")]) {
      const { machine, text } = await row({ control });
      expect(machine).toMatchObject({ ask: { status: "untested" } });
      expect(text).not.toContain("can't ask");
    }
  });

  test("a slow check is untested", async () => {
    const { machine } = await row({ control: () => new Promise<Response>(() => {}) });
    expect(machine).toMatchObject({ ask: { status: "untested", cause: "the check timed out" } });
  });

  test("unreadable trusted keys never read as ready", async () => {
    expect((await row({ peers: new Error("down") })).machine).toMatchObject({ ask: { status: "untested" } });
  });

  test("not enrolled and older are told apart", async () => {
    const enroll = await row({ read: refuse(401, "peer abc is not enrolled") });
    expect(enroll.machine).toMatchObject({ reach: "no_answer", error: "it has not enrolled this machine", fixOn: "this machine" });
    expect(enroll.text).toContain("scout mesh enroll https://peer:43110 --tier control");
    const older = await row({ read: refuse(403, "route is local-only") });
    expect(older.machine).toMatchObject({ reach: "no_answer", next: "update Scout there", fixOn: "that machine" });
  });

  test("a pin mismatch blocks asks", async () => {
    const { machine } = await row({ control: () => { throw new PeerTlsPinError("x", "https://peer:43110", "a", "b"); } });
    expect(machine).toMatchObject({ ask: { status: "blocked", cause: "its identity does not match the key this machine trusts" } });
  });

  test("a refusal on one address outlives a dead later address", async () => {
    const node = { ...peer, meshEntrypoints: [{ kind: "http", url: "https://other:43110" }] } as NodeDefinition;
    let calls = 0;
    const read = readMeshPeerJson(node, "/x", {
      signal: new AbortController().signal, timeoutMs: 100, label: "x", errorDetail: true, parse: () => true,
      peerFetch: async () => {
        if (calls++ > 0) throw new Error("refused");
        return Response.json({ detail: "peer a is not enrolled" }, { status: 401 });
      },
    });
    await expect(read).rejects.toMatchObject({ status: 401, detail: "peer a is not enrolled" });
    expect(calls).toBe(2);
  });

  test("a refusal with no reason keeps the status and claims no cause", async () => {
    expect((await row({ read: () => new Response(null, { status: 403 }) })).machine)
      .toMatchObject({ reach: "no_answer", error: "node-state HTTP 403 (denied or unsupported)", next: "scout mesh doctor" });
  });
});
