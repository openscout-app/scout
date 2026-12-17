import { httpMeshUrlsForNode } from "@openscout/runtime/mesh";
import { createMeshPeerFetch, isMeshPeerTrustError, meshPeerTrustFromRecords, trustedMeshPeersForBrokerUrl, type MeshPeerFetch } from "@openscout/runtime/mesh-peer-client";
import type { NodeDefinition, TrustedPeerRecord } from "@openscout/protocol";
import { MeshPeerHttpError, isTimeoutError, readMeshPeerJson, withinDeadline, type ScoutMeshRefusal } from "./recent.ts";

/**
 * Reading a machine's state and asking it for work need different grants, and
 * a send goes through a stricter check here. These say which of the two works,
 * and what would fix the other. Nothing here changes trust: every fix is a
 * command for a person to run.
 */

/** Whether an ask to a machine would be let through. */
export type ScoutMeshAskAccess =
  /** The machine let this one through a control route just now. */
  | { status: "ready" }
  /** Something refuses it. `fixOn` is the machine where `next` is run. */
  | ({ status: "blocked" } & ScoutMeshFix)
  /** Not established. Never a claim that an ask would fail. */
  | { status: "untested"; cause: string };

export type ScoutMeshFix = {
  cause: string;
  next: string;
  fixOn: "this machine" | "that machine";
  /** A second command, run on the other machine after `next`. */
  then?: string;
};

/** A control route that only reads. It carries no work and changes no record. */
export const CONTROL_PROBE_PATH = "/v1/mesh/observers";

/** Why a machine refused a read, from the reason its gate sent. Null when the answer names no cause we know. */
export function diagnoseRefusal(http: ScoutMeshRefusal): ScoutMeshFix | null {
  const detail = http.detail ?? "";
  const postQuantum = diagnosePostQuantumRefusal(detail);
  if (postQuantum) return postQuantum;
  if (http.status === 404 || (http.status === 403 && /route is local-only/.test(detail))) {
    return { cause: "it runs an older Scout without this read", next: "update Scout there", fixOn: "that machine" };
  }
  if (http.status === 401 && /is not enrolled/.test(detail)) {
    // `--tier` here would set what *it* may do on this machine; its grant to us is set when it approves.
    return {
      cause: "it has not enrolled this machine",
      next: `scout mesh enroll ${enrollAddress(http.url)}`,
      then: "scout mesh enroll --approve <id> --tier control",
      fixOn: "this machine",
    };
  }
  if (http.status === 401 && /acceptable skew/.test(detail)) {
    return { cause: "its clock and this one disagree", next: "correct the clock on both machines", fixOn: "that machine" };
  }
  if (http.status === 403 && /grant tier \w+ does not satisfy/.test(detail)) return controlGrantFix();
  return null;
}

/**
 * Scout 0.7.2 refuses classical-only peers. `peer_not_post_quantum` names the
 * machine that must upgrade; `peer_pq_key_unknown` means the refusing machine
 * has not yet read this machine's hybrid card.
 */
export function diagnosePostQuantumRefusal(text: string): ScoutMeshFix | null {
  if (/peer_not_post_quantum: .* has not published a post-quantum key/.test(text)) {
    return {
      cause: "it runs a post-quantum Scout but has not published its post-quantum key yet",
      next: "scout app restart",
      fixOn: "that machine",
    };
  }
  if (/peer_not_post_quantum/.test(text)) {
    const version = /Scout (\S+) on /.exec(text)?.[1];
    return {
      cause: `it is not post-quantum${version ? ` (Scout ${version})` : ""}; Scout 0.7.2 or newer is required`,
      next: "scout update",
      fixOn: "that machine",
    };
  }
  if (/peer_pq_key_unknown/.test(text)) {
    return {
      cause: "it has not read this machine's post-quantum key yet",
      next: "scout mesh doctor",
      fixOn: "that machine",
    };
  }
  return null;
}

/** The peer names its own address, so it is copied into a command only when it is a plain origin. */
function enrollAddress(url: string): string {
  try {
    const parsed = new URL(url);
    const plain = /^https?:$/.test(parsed.protocol) && /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)$/i.test(parsed.hostname);
    // A bracketed IPv6 host is a glob in zsh.
    if (plain) return parsed.hostname.startsWith("[") ? `'${parsed.origin}'` : parsed.origin;
  } catch {
    // Not an address; leave the placeholder.
  }
  return "<its address>";
}

function controlGrantFix(): ScoutMeshFix {
  return {
    cause: "it lets this machine read but not ask",
    next: "scout mesh grant <this machine's key-id> control",
    fixOn: "that machine",
  };
}

/**
 * Says which machines collide on one address. Either may be live: two machines
 * can share one stale address. Several keys of one machine are not a conflict
 * here; the runtime sends with the key that machine presents and drops the rest.
 */
function conflictFix(url: string, nodes: NodeDefinition[], peers: readonly TrustedPeerRecord[]): ScoutMeshFix {
  const claims = new Set(nodes.filter((node) => httpMeshUrlsForNode(node).some((claimed) => bare(claimed) === bare(url))).map((node) => node.id));
  const claimants = new Set(peers.flatMap((peer) => peer.nodeId && claims.has(peer.nodeId) ? [peer.nodeId] : []));
  const named = [...new Set(peers
    .filter((peer) => peer.nodeId && claims.has(peer.nodeId))
    .map((peer) => `${plainText(peer.label || peer.nodeId || "")} ${plainText(peer.keyId.slice(0, 8))}`))];
  return {
    cause: `${claimants.size} machines this one trusts claim ${plainText(url)}: ${named.join(", ")}; one address is stale, so compare keys before revoking any`,
    next: "scout mesh peers",
    then: "scout mesh card",
    fixOn: "this machine",
  };
}

function bare(url: string): string {
  return url.replace(/\/$/, "");
}

function plainText(text: string): string {
  return text.replace(/[^\x20-\x7e]|`/g, "?").slice(0, 80);
}

/** Two machines that claim one address stop every send to it before it leaves this host. */
export function diagnoseLocalTrust(
  node: NodeDefinition,
  nodes: Iterable<NodeDefinition>,
  peers: readonly TrustedPeerRecord[],
): ScoutMeshFix | null {
  const known = Array.from(nodes);
  for (const url of httpMeshUrlsForNode(node)) {
    try {
      trustedMeshPeersForBrokerUrl(url, known, peers);
    } catch {
      return conflictFix(url, known, peers);
    }
  }
  return null;
}

/**
 * Would an ask to this machine be let through? Checks local trust first, since
 * the runtime refuses there before sending, then reads a control route.
 */
export async function checkAskAccess(
  node: NodeDefinition,
  input: {
    nodes: Iterable<NodeDefinition>;
    /** Null when the local runtime could not list them. */
    peers: readonly TrustedPeerRecord[] | null;
    peerFetch?: MeshPeerFetch;
    timeoutMs: number;
  },
): Promise<ScoutMeshAskAccess> {
  const local = input.peers ? diagnoseLocalTrust(node, input.nodes, input.peers) : null;
  if (local) return { status: "blocked", ...local };
  // The runtime pins each trusted key when it sends; check through the same
  // pins. Of several keys for one machine, the one it presents is checked; the
  // runtime drops the others on its next send, so this check only reads.
  const nodes = Array.from(input.nodes);
  const peers = input.peers ?? [];
  const peerFetch = input.peerFetch ?? createMeshPeerFetch({
    log: () => {},
    ...meshPeerTrustFromRecords({ nodes: () => nodes, peers: () => peers }),
  });
  try {
    await withinDeadline(input.timeoutMs, (signal) => readMeshPeerJson(node, CONTROL_PROBE_PATH, {
      peerFetch, signal, timeoutMs: input.timeoutMs, label: "ask check", errorDetail: true, parse: () => true,
    }));
  } catch (error) {
    if (isMeshPeerTrustError(error)) {
      return {
        status: "blocked",
        cause: "its identity does not match the key this machine trusts",
        next: "scout mesh doctor",
        fixOn: "this machine",
      };
    }
    if (error instanceof MeshPeerHttpError) {
      // An older machine may take asks without having this route.
      const missing = error.status === 404 || /route is local-only/.test(error.detail ?? "");
      const refusal = missing ? null : diagnoseRefusal(error);
      if (refusal) return { status: "blocked", ...refusal };
      return { status: "untested", cause: missing ? "it lacks the route that checks this" : `the check answered HTTP ${error.status}` };
    }
    return { status: "untested", cause: isTimeoutError(error) ? "the check timed out" : "the check failed" };
  }
  return input.peers ? { status: "ready" } : { status: "untested", cause: "this machine's trusted keys could not be read" };
}
