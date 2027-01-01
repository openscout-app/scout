/**
 * Which session is running this command, and the one address that reaches it.
 *
 * A return address is a claim about identity, so it comes only from what the
 * process owns: its harness session id, or the managed agent id Scout launched
 * it with. The folder's default agent is not evidence, because another session
 * in the same folder has the same one. When the evidence does not settle on a
 * single usable address, the result says why and offers candidates, and never
 * picks one.
 */
import type { AgentEndpoint } from "@openscout/protocol";

import {
  callerHarnessClaims,
  normalizeCallerHarness,
  type CallerHarnessClaim,
  type CallerHarnessName,
} from "./session-env.ts";

export type SelfSessionIdentity = {
  harness?: CallerHarnessName;
  sessionId?: string;
  /** The agent id Scout launched this process with. */
  agentId?: string;
};

export type SelfSessionIdentityResult =
  | { kind: "identified"; identity: SelfSessionIdentity }
  | { kind: "ambiguous"; claims: CallerHarnessClaim[] }
  | { kind: "unidentified" };

/** What the process tree says about the harness that runs this command. */
export type HarnessAncestry = {
  /** Harness names the walk can recognize. It passes over any other harness unseen. */
  recognized: readonly string[];
  /** The nearest harness above this command, null for none, undefined when the tree cannot be read. */
  nearest: () => string | null | undefined;
  /** Two copies of the same harness can share a single managed agent variable. */
  nestedInSameHarness?: (harness: CallerHarnessName) => boolean;
};

/**
 * The environment settles identity when it speaks for one harness. A harness
 * started inside another inherits its parent's ids and its Scout pin, so then
 * the nearest harness process decides, and nothing else may.
 */
export function resolveSelfSessionIdentity(
  env: NodeJS.ProcessEnv,
  agentId: string | undefined,
  ancestry: HarnessAncestry,
): SelfSessionIdentityResult {
  const { explicitSessionId, pinnedHarness, claims } = callerHarnessClaims(env);
  if (explicitSessionId) return { kind: "identified", identity: { sessionId: explicitSessionId } };

  let claim = claims[0];
  if (claims.length > 1) {
    const chosen = harnessFromAncestry(claims, pinnedHarness, ancestry);
    if (!chosen) return { kind: "ambiguous", claims };
    claim = chosen;
  }
  // The agent id belongs to the harness Scout launched, not to one nested in it.
  const inherited = agentId && claim && (
    (pinnedHarness && claim.harness !== pinnedHarness) || ancestry.nestedInSameHarness?.(claim.harness)
  );
  const ownAgentId = inherited ? undefined : agentId;
  if (!claim?.sessionId && !ownAgentId) return { kind: "unidentified" };
  return { kind: "identified", identity: { ...claim, ...(ownAgentId ? { agentId: ownAgentId } : {}) } };
}

function harnessFromAncestry(
  claims: CallerHarnessClaim[],
  pinnedHarness: CallerHarnessName | undefined,
  ancestry: HarnessAncestry,
): CallerHarnessClaim | undefined {
  const nearest = ancestry.nearest();
  if (nearest === undefined) return undefined;
  if (nearest === null) return claims.find((claim) => claim.harness === pinnedHarness);
  const visible = new Set(ancestry.recognized.map((name) => normalizeCallerHarness(name)));
  // An unseen harness could sit below the one the walk found.
  if (!claims.every((claim) => visible.has(claim.harness))) return undefined;
  const harness = normalizeCallerHarness(nearest);
  return claims.find((claim) => claim.harness === harness);
}

export type SelfSessionAddressStatus =
  /** Exactly one usable address reaches this session. */
  | "resolved"
  /** Several harnesses or several addresses fit, and nothing settles which. */
  | "ambiguous"
  /** The managed agent this process names is registered to a different harness session. */
  | "mismatch"
  /** This session is registered, but the registration has ended or been replaced. */
  | "unavailable"
  /** The session is known, but the runtime holds no registration for it. */
  | "unregistered"
  /** Nothing in the environment names a session. */
  | "unidentified";

type AddressEntry = { address: string; reachability: "live" | "resumable" | "unavailable" };

export type SelfSessionAddressMatch<Entry extends AddressEntry> = {
  status: Exclude<SelfSessionAddressStatus, "unidentified">;
  /** Set only when `status` is `resolved`. */
  entry: Entry | null;
  /** What was considered and not chosen. Shown for diagnosis, not for use. */
  candidates: Entry[];
};

const NATIVE_SESSION_ID_KEYS = ["externalSessionId", "threadId", "nativeSessionId", "observedSessionId"] as const;

export function matchSelfSessionAddress<Entry extends AddressEntry>(input: {
  identity: SelfSessionIdentity;
  /** Endpoints on the runtime's own node. */
  endpoints: AgentEndpoint[];
  matchesSession: (endpoint: AgentEndpoint, sessionId: string) => boolean;
  addressEntries: (endpoints: AgentEndpoint[]) => Entry[];
}): SelfSessionAddressMatch<Entry> {
  const { harness, sessionId, agentId } = input.identity;
  const endpointHarness = (endpoint: AgentEndpoint) => normalizeCallerHarness(endpoint.harness);
  // A polling mailbox registers as `bridge`, which names no harness. It can
  // hold any session. A Claude endpoint can never be a Codex session.
  const compatible = input.endpoints.filter((endpoint) => {
    const registered = endpointHarness(endpoint);
    return !harness || !registered || registered === harness;
  });

  const bound = agentId ? compatible.filter((endpoint) => endpoint.agentId === agentId) : [];
  const recordsOtherSession = (endpoint: AgentEndpoint) => {
    if (!sessionId) return false;
    const recorded = NATIVE_SESSION_ID_KEYS.map((key) => endpoint.metadata?.[key])
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    return recorded.length > 0 && !recorded.some((value) => value.trim() === sessionId);
  };

  // Strongest evidence first. A relay copy of a worker carries only the
  // observed id, so it must not compete with the registration it copies.
  const evidence = [
    sessionId ? compatible.filter((endpoint) => input.matchesSession(endpoint, sessionId)) : [],
    sessionId ? compatible.filter((endpoint) => endpoint.metadata?.observedSessionId === sessionId) : [],
    // A managed worker has no recorded harness id until its first turn reports one.
    bound.filter((endpoint) => !recordsOtherSession(endpoint)),
  ];
  const preferences: Array<(endpoint: AgentEndpoint) => boolean> = [
    (endpoint) => Boolean(agentId) && endpoint.agentId === agentId,
    (endpoint) => Boolean(harness) && endpointHarness(endpoint) === harness,
  ];
  for (const matches of evidence) {
    let usable = matches.filter((endpoint) => usableEntries(input.addressEntries([endpoint])).length > 0);
    if (usable.length === 0) continue;
    for (const prefer of preferences) {
      const preferred = usable.filter(prefer);
      if (preferred.length > 0) usable = preferred;
    }
    const entries = usableEntries(input.addressEntries(usable));
    return entries.length === 1
      ? { status: "resolved", entry: entries[0]!, candidates: [] }
      : { status: "ambiguous", entry: null, candidates: entries };
  }

  const retired = input.addressEntries([...new Set(evidence.flat())]);
  if (retired.length > 0) return { status: "unavailable", entry: null, candidates: retired };
  const others = input.addressEntries(bound);
  return { status: others.length > 0 ? "mismatch" : "unregistered", entry: null, candidates: others };
}

function usableEntries<Entry extends AddressEntry>(entries: Entry[]): Entry[] {
  return entries.filter((entry) => entry.reachability !== "unavailable");
}

/** One plain explanation and the next step, for every result that yields no address. */
export function explainSelfSessionAddress(
  status: Exclude<SelfSessionAddressStatus, "resolved">,
  context: { identity?: SelfSessionIdentity; claims?: CallerHarnessClaim[] } = {},
): string {
  const { identity, claims } = context;
  const session = identity?.sessionId
    ? `${identity.harness ? `${identity.harness} ` : ""}session ${identity.sessionId}`
    : `agent ${identity?.agentId ?? "unknown"}`;
  const attach = identity?.harness === "codex" && identity.sessionId
    ? "Try session_attach_current with the pairing bridge running. If another app has the thread open, use session_attach in the MCP mailbox profile. Pass this thread ID as nativeSessionId and read incoming asks with session_poll."
    : "Attach it with the Scout MCP tool session_attach_current, then run this again.";
  switch (status) {
    case "unidentified":
      return "Nothing in this environment names a harness session, so it has no return address. The folder's agent is not this session. Run this inside the session, or pass its id: scout session address <id>.";
    case "unregistered":
      return `This ${session} has no return address on this runtime yet. ${attach}`;
    case "unavailable":
      return `The registration for ${session} has ended or been replaced. Do not use the listed candidates as a return address. ${attach}`;
    case "mismatch":
      return `This process carries the agent id ${identity?.agentId ?? "unknown"}, but that agent is registered to a different session than this ${session}. This is usually a session started inside the managed one. The listed candidate reaches the other session.`;
    case "ambiguous":
      return claims
        ? `This environment names more than one harness (${claims.map((claim) => claim.sessionId ? `${claim.harness} ${claim.sessionId}` : claim.harness).join(", ")}), and the process tree does not settle which one is calling. Pass your own session id: scout session address <id>.`
        : `More than one registration can receive for ${session}. Choose one of the listed candidates yourself, or pass a selector.`;
  }
}
