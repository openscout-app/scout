import { createMeshPeerFetch, isMeshPeerTrustError, trustedMeshPeersForBrokerUrl, type MeshPeerFetch } from "@openscout/runtime/mesh-peer-client";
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
      cause: `it is not post-quantum${version ? ` (Scout ${version})` : ""}; a post-quantum Scout release is required`,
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

/** The runtime pins each trusted key when it sends; an ask check goes through the same pins. */
export function createAskCheckFetch(
  nodes: Iterable<NodeDefinition>,
  peers: readonly TrustedPeerRecord[] | null,
): MeshPeerFetch {
  const known = Array.from(nodes);
  return createMeshPeerFetch({
    log: () => {},
    trustedPeers: (url) => peers ? trustedMeshPeersForBrokerUrl(url, known, peers) : [],
  });
}

/**
 * Would an ask to this machine be let through? Reads a control route through
 * the trust the runtime sends with. When several trusted keys claim the
 * machine, the key it presents decides, as it does for the runtime; only a key
 * that matches none of them blocks the ask.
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
  const peerFetch = input.peerFetch ?? createAskCheckFetch(input.nodes, input.peers);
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
