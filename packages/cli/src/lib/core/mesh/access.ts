import { httpMeshUrlsForNode } from "@openscout/runtime/mesh";
import { createMeshPeerFetch, isMeshPeerTrustError, trustedMeshPeerForBrokerUrl, type MeshPeerFetch } from "@openscout/runtime/mesh-peer-client";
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
};

/** A control route that only reads. It carries no work and changes no record. */
export const CONTROL_PROBE_PATH = "/v1/mesh/observers";

/** Why a machine refused a read, from the reason its gate sent. Null when the answer names no cause we know. */
export function diagnoseRefusal(http: ScoutMeshRefusal): ScoutMeshFix | null {
  const detail = http.detail ?? "";
  if (http.status === 404 || (http.status === 403 && /route is local-only/.test(detail))) {
    return { cause: "it runs an older Scout without this read", next: "update Scout there", fixOn: "that machine" };
  }
  if (http.status === 401 && /is not enrolled/.test(detail)) {
    return { cause: "it has not enrolled this machine", next: `scout mesh enroll ${http.url} --tier control`, fixOn: "this machine" };
  }
  if (http.status === 401 && /acceptable skew/.test(detail)) {
    return { cause: "its clock and this one disagree", next: "correct the clock on both machines", fixOn: "that machine" };
  }
  if (http.status === 403 && /grant tier \w+ does not satisfy/.test(detail)) return controlGrantFix();
  return null;
}

function controlGrantFix(): ScoutMeshFix {
  return {
    cause: "it lets this machine read but not ask",
    next: "scout mesh grant <this machine's key-id> control",
    fixOn: "that machine",
  };
}

/** Two keys that claim one machine stop every send before it leaves this host. */
export function diagnoseLocalTrust(
  node: NodeDefinition,
  nodes: Iterable<NodeDefinition>,
  peers: readonly TrustedPeerRecord[],
): ScoutMeshFix | null {
  const known = Array.from(nodes);
  for (const url of httpMeshUrlsForNode(node)) {
    try {
      trustedMeshPeerForBrokerUrl(url, known, peers);
    } catch {
      return {
        cause: "this machine trusts conflicting keys for its address; revoke the one it no longer uses",
        next: "scout mesh peers",
        fixOn: "this machine",
      };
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
  // The runtime pins each trusted key when it sends; check through the same pins.
  const nodes = Array.from(input.nodes);
  const trusted = (url: string) => input.peers ? trustedMeshPeerForBrokerUrl(url, nodes, input.peers) : undefined;
  const peerFetch = input.peerFetch ?? createMeshPeerFetch({
    log: () => {},
    expectedPeerKeyId: (url) => trusted(url)?.keyId,
    expectedPeerTlsPin: (url) => trusted(url)?.tlsSpkiFingerprint,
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
