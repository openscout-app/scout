import { scoutBrokerPaths, type MeshPeerReadAnswer } from "@openscout/protocol";
import { PeerCardVerificationError, type MeshPeerFetch } from "@openscout/runtime/mesh-peer-client";

const readByRuntime = new WeakSet<Response>();

/**
 * True when the local runtime made this read. Its client sends only to a peer
 * that proves the key this machine trusts, as it does for an ask.
 */
export function wasReadByRuntime(response: Response): boolean {
  return readByRuntime.has(response);
}

/**
 * Peer reads through the local runtime. It talks to every peer each minute, so
 * it already holds their verified cards and pins, while a new process has to
 * fetch, verify and dial all over again. See `mesh-peer-read.ts` in the
 * runtime for what it will read.
 *
 * `direct` is this process's own peer client. It takes over when the runtime
 * gives no answer of its own: an older Scout without the route, or a caller it
 * does not serve. It is built once, on first use.
 */
export function createRelayedPeerFetch(
  readLocal: (path: string, signal: AbortSignal) => Promise<unknown>,
  direct: () => MeshPeerFetch,
  options: {
    /** What a peer that fails the runtime's trust check means here: the final answer, or a direct read. */
    refused: "throw" | "direct";
  },
): MeshPeerFetch {
  let own: MeshPeerFetch | undefined;
  const readDirect: MeshPeerFetch = (...request) => (own ??= direct())(...request);
  return async (baseUrl, path, init = {}) => {
    const signal = init.signal ?? new AbortController().signal;
    let answer: MeshPeerReadAnswer | undefined;
    try {
      answer = await readLocal(
        `${scoutBrokerPaths.v1.meshPeerRead}?${new URLSearchParams({ url: baseUrl, path })}`,
        signal,
      ) as MeshPeerReadAnswer | undefined;
    } catch {
      signal.throwIfAborted();
    }
    if (answer?.kind !== "mesh-peer-read") return readDirect(baseUrl, path, init);
    switch (answer.outcome) {
      case "answered": {
        const response = new Response(answer.body || null, { status: answer.status, headers: { "content-type": "application/json" } });
        readByRuntime.add(response);
        return response;
      }
      case "refused":
        if (options.refused === "direct") return readDirect(baseUrl, path, init);
        throw new PeerCardVerificationError(answer.message, baseUrl);
      case "timeout":
        throw new DOMException(answer.message, "TimeoutError");
      default:
        throw new Error(answer.message);
    }
  };
}
