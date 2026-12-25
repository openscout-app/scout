import type { MeshPeerReadAnswer, NodeDefinition } from "@openscout/protocol";
import { httpMeshUrlsForNode } from "./mesh-dial-order.js";
import { isMeshPeerTrustError, type MeshPeerFetch } from "./mesh-peer-client.js";

/**
 * `GET /v1/mesh/peer-read`: read one fixed route of a known peer for a local
 * caller, such as `scout hosts`.
 *
 * A short-lived process that reads a peer by itself starts cold. It fetches
 * and verifies the peer's card, opens several TLS connections and signs with a
 * cold JIT. This runtime talks to the same peers each minute and already holds
 * their verified cards and pins, so it sends only the signed read.
 *
 * It adds no authority. The read goes through the client that carries every
 * send to a peer, so the same trusted key, card and TLS pin must match. The
 * caller picks an address that a known node advertises and one of the reads
 * below. It cannot choose a method, a header or any other path.
 */
const PEER_READS: Readonly<Record<string, readonly string[]>> = {
  "/v1/mesh/node-state": ["projectRoot", "agentId"],
  "/v1/mesh/observers": [],
};

/** The longest per-machine deadline a caller has (`scout hosts <host>`). */
export const MESH_PEER_READ_TIMEOUT_MS = 5_000;

export class MeshPeerReadError extends Error {
  constructor(readonly status: 400 | 404, readonly code: string) { super(code); }
}

function allowedPath(path: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  let url: URL;
  try { url = new URL(path, "http://peer"); } catch { return null; }
  const parameters = Object.hasOwn(PEER_READS, url.pathname) ? PEER_READS[url.pathname] : undefined;
  if (!parameters || url.host !== "peer" || url.hash) return null;
  return [...url.searchParams.keys()].every((name) => parameters.includes(name)) ? url.pathname + url.search : null;
}

function isTimeout(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; current = current.cause, depth += 1) {
    if (current.name === "TimeoutError") return true;
  }
  return false;
}

export function createMeshPeerRead(deps: {
  nodes: () => Iterable<NodeDefinition>;
  localNodeId: string;
  peerFetch: MeshPeerFetch;
  timeoutMs?: number;
}): (input: { url: string | null; path: string | null }) => Promise<MeshPeerReadAnswer> {
  const trimmed = (url: string) => url.replace(/\/$/, "");
  return async (input) => {
    const path = input.path ? allowedPath(input.path) : null;
    if (!input.url || !path) throw new MeshPeerReadError(400, "invalid_mesh_peer_read");
    const wanted = trimmed(input.url);
    // Only an address in this runtime's own registry, never one a caller made up.
    const url = Array.from(deps.nodes())
      .filter((node) => node.id !== deps.localNodeId)
      .flatMap(httpMeshUrlsForNode)
      .find((known) => trimmed(known) === wanted);
    if (!url) throw new MeshPeerReadError(404, "unknown_mesh_peer_url");
    try {
      const response = await deps.peerFetch(url, path, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(deps.timeoutMs ?? MESH_PEER_READ_TIMEOUT_MS),
      });
      return { kind: "mesh-peer-read", outcome: "answered", status: response.status, body: await response.text() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        kind: "mesh-peer-read",
        outcome: isMeshPeerTrustError(error) ? "refused" : isTimeout(error) ? "timeout" : "failed",
        message,
      };
    }
  };
}
