import { describe, expect, test } from "bun:test";
import type { NodeDefinition } from "@openscout/protocol";

import { PeerCardVerificationError, PeerTlsPinError, type MeshPeerFetch } from "./mesh-peer-client.js";
import { createMeshPeerRead } from "./mesh-peer-read.js";

const node = (id: string, brokerUrl: string, extra: string[] = []) => ({
  id, meshId: "mesh", name: id, brokerUrl,
  meshEntrypoints: extra.map((url) => ({ kind: "http", url })),
}) as unknown as NodeDefinition;
const nodes = [node("here", "https://192.0.2.1:43110"), node("peer", "https://192.0.2.2:43110/", ["https://198.51.100.2:43110"])];
const STATE = "/v1/mesh/node-state";

function reader(peerFetch: MeshPeerFetch = async () => Response.json({ ok: true })) {
  const calls: Array<{ url: string; path: string; method?: string }> = [];
  const read = createMeshPeerRead({
    nodes: () => nodes, localNodeId: "here", timeoutMs: 40,
    peerFetch: async (url, path, init) => { calls.push({ url, path, method: init?.method }); return peerFetch(url, path, init); },
  });
  return { read, calls };
}

describe("mesh peer read", () => {
  test("relays the peer's status and body unchanged, from any address the peer advertises", async () => {
    const { read, calls } = reader(async () => new Response('{"detail":"peer abc is not enrolled"}', { status: 401 }));
    for (const url of ["https://192.0.2.2:43110", "https://198.51.100.2:43110"]) {
      expect(await read({ url, path: `${STATE}?projectRoot=%2Fwork%2Fa` })).toEqual({
        kind: "mesh-peer-read", outcome: "answered", status: 401, body: '{"detail":"peer abc is not enrolled"}',
      });
    }
    expect(calls.map((call) => call.path)).toEqual([`${STATE}?projectRoot=%2Fwork%2Fa`, `${STATE}?projectRoot=%2Fwork%2Fa`]);
  });

  test("reads only a known peer's address, never this machine's or one the caller made up", async () => {
    const { read, calls } = reader();
    for (const url of ["https://192.0.2.1:43110", "https://203.0.113.9:43110", "https://192.0.2.2:22", "https://192.0.2.2:43110@evil.example", "http://192.0.2.2:43110"]) {
      await expect(read({ url, path: STATE })).rejects.toMatchObject({ status: 404, code: "unknown_mesh_peer_url" });
    }
    expect(calls).toEqual([]);
  });

  test("reads only the listed routes with their own parameters", async () => {
    const { read, calls } = reader();
    for (const path of [null, "", "/v1/node", "/v1/mesh/snapshot", "/v1/mesh/knowledge/search?q=x", "/v1/mesh/observers?all=1", `${STATE}?cursor=1`,
      `${STATE}/../tasks/ask`, `${STATE}#x`, `//evil.example${STATE}`, `https://evil.example${STATE}`, "constructor", "/constructor"]) {
      await expect(read({ url: "https://192.0.2.2:43110", path })).rejects.toMatchObject({ status: 400, code: "invalid_mesh_peer_read" });
    }
    await expect(read({ url: null, path: STATE })).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  test("a peer that fails its trust check is refused, and is not mistaken for one that is down", async () => {
    const outcome = async (error: Error) => reader(async () => { throw error; }).read({ url: "https://192.0.2.2:43110", path: STATE });
    expect(await outcome(new PeerCardVerificationError("wrong key", "https://192.0.2.2:43110"))).toEqual({ kind: "mesh-peer-read", outcome: "refused", message: "wrong key" });
    expect(await outcome(new PeerTlsPinError("wrong pin", "https://192.0.2.2:43110", "a", "b"))).toMatchObject({ outcome: "refused", message: "wrong pin" });
    expect(await outcome(new Error("connection refused"))).toMatchObject({ outcome: "failed", message: "connection refused" });
    expect(await outcome(new Error("card", { cause: new DOMException("late", "TimeoutError") }))).toMatchObject({ outcome: "timeout" });
  });

  test("a peer that never answers ends at the deadline, and does not hold up another", async () => {
    const { read } = reader((_url, path, init) => path === STATE
      ? new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)))
      : Promise.resolve(Response.json({ observers: [] })));
    const finished: string[] = [];
    const [slow, quick] = await Promise.all([STATE, "/v1/mesh/observers"].map(async (path) => {
      const answer = await read({ url: "https://192.0.2.2:43110", path });
      finished.push(path);
      return answer;
    }));
    expect(slow).toMatchObject({ outcome: "timeout" });
    expect(quick).toMatchObject({ outcome: "answered", status: 200 });
    expect(finished).toEqual(["/v1/mesh/observers", STATE]);
  });
});
