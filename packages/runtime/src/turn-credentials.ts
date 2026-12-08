/**
 * The runtime's side of turn credentials: issue one when it dispatches an
 * agent turn for an ask, and verify one presented back, including that the
 * turn is still live. The wire form and offline check live in
 * @openscout/protocol (turn-credentials.ts).
 */
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import {
  DEFAULT_TURN_SCOPE,
  TURN_CREDENTIAL_PROTOCOL,
  TURN_CREDENTIAL_TTL_MS,
  TURN_SCOPE_METADATA_KEY,
  TurnCredentialError,
  checkTurnCredentialTime,
  decodeTurnCredential,
  encodeTurnCredential,
  isAccessAction,
  turnCredentialSigningInput,
  type AccessAction,
  type FlightRecord,
  type InvocationRequest,
  type ScoutReplyContext,
  type TurnCredentialClaims,
} from "@openscout/protocol";

import { brokerAttributionFromMetadata } from "./broker-attribution.js";
import { isTerminalFlightState } from "./broker-local-invocation-helpers.js";
import { nodeKeyId, signNodePayload, verifyNodeSignature, type NodeIdentity } from "./node-identity-wire.js";

/**
 * The scope an ask requests. Absent means the default scope. A present but
 * malformed value narrows to nothing rather than widening to the default.
 */
export function requestedTurnScope(invocation: Pick<InvocationRequest, "metadata">): AccessAction[] {
  const raw = invocation.metadata?.[TURN_SCOPE_METADATA_KEY];
  if (raw === undefined) return [...DEFAULT_TURN_SCOPE];
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(isAccessAction))];
}

type SleepClocks = { awake: number; continuous: number };
type ReadClocks = () => SleepClocks;

/** Darwin's monotonic raw clock includes suspend; uptime raw excludes it.
 * Resolve the fixed system library only on supported brokers. Never estimate
 * sleep from a missed heartbeat or credit a wall-clock adjustment. */
export function darwinSleepClocks(): ReadClocks | undefined {
  if (process.platform !== "darwin" || !process.versions.bun) return undefined;
  try {
    const { dlopen } = createRequire(import.meta.url)("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", { clock_gettime_nsec_np: { args: ["i32"], returns: "u64" } });
    const read = (id: number) => Number(lib.symbols.clock_gettime_nsec_np(id) / 1_000_000n);
    return () => ({ awake: read(8), continuous: read(4) }); // CLOCK_UPTIME_RAW, CLOCK_MONOTONIC_RAW
  } catch { return undefined; }
}

/** Issuer-local suspend credit. Nothing is persisted, renewed on use, or
 * trusted from the client. Eviction, restart or absent clocks lose grace. */
const LIVE_WINDOW_MS = 24 * 60 * 60_000;
export class LiveTurnWindow {
  private readonly samples = new Map<string, SleepClocks>();
  constructor(private readonly clocks?: ReadClocks) {}
  record(claims: TurnCredentialClaims): void {
    if (!this.clocks) return;
    if (this.samples.size >= 8192) this.samples.delete(this.samples.keys().next().value!);
    this.samples.set(claims.id, this.clocks());
  }
  coversSleep(claims: TurnCredentialClaims, now: number): boolean {
    const start = this.samples.get(claims.id);
    if (!start || !this.clocks) return false;
    const current = this.clocks();
    const awake = current.awake - start.awake, elapsed = current.continuous - start.continuous;
    const suspended = elapsed - awake;
    const ttl = claims.expiresAt - claims.issuedAt;
    if (now >= claims.issuedAt + LIVE_WINDOW_MS || elapsed >= LIVE_WINDOW_MS || awake >= ttl) {
      this.samples.delete(claims.id);
      return false;
    }
    return awake >= 0 && suspended >= 1000 && now - suspended < claims.expiresAt;
  }
}

export type TurnCredentialIssueInput = {
  identity: NodeIdentity;
  nodeId: string;
  invocation: InvocationRequest;
  flight: Pick<FlightRecord, "id" | "invocationId" | "targetAgentId">;
  now?: number;
  ttlMs?: number;
  liveWindow?: LiveTurnWindow;
};

export function issueTurnCredential(input: TurnCredentialIssueInput): { credential: string; claims: TurnCredentialClaims } {
  const now = input.now ?? Date.now();
  if (input.flight.invocationId !== input.invocation.id) throw new TurnCredentialError("turn_not_live", "flight does not belong to the invocation");
  const attribution = brokerAttributionFromMetadata(input.invocation.metadata);
  const claims: TurnCredentialClaims = {
    protocol: TURN_CREDENTIAL_PROTOCOL,
    id: `turn-${randomBytes(12).toString("hex")}`,
    issuerKeyId: nodeKeyId(input.identity.publicKey),
    nodeId: input.nodeId,
    invocationId: input.invocation.id,
    flightId: input.flight.id,
    agentId: input.flight.targetAgentId,
    // No verified attribution means the runtime cannot vouch for the asker.
    initiatorId: attribution?.rootActorId ?? input.invocation.requesterId,
    initiatorSource: attribution?.source ?? "unverified",
    scope: requestedTurnScope(input.invocation),
    issuedAt: now,
    expiresAt: now + Math.min(input.ttlMs ?? TURN_CREDENTIAL_TTL_MS, TURN_CREDENTIAL_TTL_MS),
  };
  const signature = Buffer.from(signNodePayload(input.identity, Buffer.from(turnCredentialSigningInput(claims))), "base64");
  const credential = encodeTurnCredential(claims, signature);
  if (input.ttlMs === undefined) input.liveWindow?.record(claims);
  return { credential, claims };
}

export type TurnCredentialVerifyInput = {
  publicKey: string;
  nodeId: string;
  liveWindow?: LiveTurnWindow;
  flight: (flightId: string) => Pick<FlightRecord, "id" | "invocationId" | "targetAgentId" | "state"> | undefined;
  now?: number;
};

/** Signature, issuer, time, and that the flight is still running for the same agent. */
export function verifyTurnCredential(token: unknown, input: TurnCredentialVerifyInput): TurnCredentialClaims {
  const { claims, signedBytes, signature } = decodeTurnCredential(token);
  if (claims.issuerKeyId !== nodeKeyId(input.publicKey) || claims.nodeId !== input.nodeId) {
    throw new TurnCredentialError("turn_credential_issuer", "turn credential was issued by another runtime");
  }
  if (!verifyNodeSignature(input.publicKey, Buffer.from(signedBytes), Buffer.from(signature).toString("base64"))) {
    throw new TurnCredentialError("turn_credential_signature", "turn credential signature does not verify");
  }
  const now = input.now ?? Date.now();
  if (!(now >= claims.expiresAt && input.liveWindow?.coversSleep(claims, now))) checkTurnCredentialTime(claims, now);
  const flight = input.flight(claims.flightId);
  if (!flight || flight.id !== claims.flightId || flight.invocationId !== claims.invocationId || flight.targetAgentId !== claims.agentId || !["waking", "running", "waiting"].includes(flight.state)) {
    throw new TurnCredentialError("turn_not_live", "the turn's flight has ended or does not match");
  }
  return claims;
}

/**
 * The runtime installs one issuer at startup; prompt and reply-context builders
 * attach its credential to a dispatched turn. With none installed (tests,
 * embedded use) turns carry no credential.
 */
export type TurnCredentialIssuer = (invocation: InvocationRequest) => NonNullable<ScoutReplyContext["turn"]> | undefined;
let installedIssuer: TurnCredentialIssuer | undefined;

export function installTurnCredentialIssuer(issuer: TurnCredentialIssuer | undefined): void {
  installedIssuer = issuer;
}

export function turnCredentialForInvocation(invocation: InvocationRequest): ScoutReplyContext["turn"] {
  try { return installedIssuer?.(invocation); } catch { return undefined; }
}

/** Issuer for a runtime: finds the invocation's flight and signs with the node key. */
export function createTurnCredentialIssuer(input: {
  identity: NodeIdentity;
  nodeId: () => string;
  liveWindow?: LiveTurnWindow;
  flightForInvocation: (invocationId: string) => Pick<FlightRecord, "id" | "invocationId" | "targetAgentId" | "state"> | undefined;
  now?: () => number;
}): TurnCredentialIssuer {
  return (invocation) => {
    const flight = input.flightForInvocation(invocation.id);
    if (!flight || isTerminalFlightState(flight.state)) return undefined;
    const { credential, claims } = issueTurnCredential({ identity: input.identity, nodeId: input.nodeId(), invocation, flight, liveWindow: input.liveWindow, now: input.now?.() });
    return { credential, flightId: claims.flightId, expiresAt: claims.expiresAt };
  };
}
