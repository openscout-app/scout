import { describe, expect, test } from "bun:test";
import { brokerAttributionFor, brokerAttributionRequiresOperator, brokerAttributionFromMetadata, SenderUnverifiedError, UNAUTHENTICATED_LOCAL_ACTOR_ID } from "./broker-attribution.js";

const people = new Set(["operator", "person-two"]);

describe("broker attribution", () => {
  test("missing ingress is not operator proof; canonical principal wins over legacy flags", () => {
    expect(() => brokerAttributionFor({})).toThrow(SenderUnverifiedError);
    expect(brokerAttributionRequiresOperator(undefined)).toBe(false);
    const guest = { transport: "loopback", operator: true, principal: { kind: "guest", grantId: "g", keyId: "guest-key" } } as const;
    expect(brokerAttributionFor({ context: guest, claimedActorId: "operator" })).toMatchObject({ actorId: "guest-key", claimedActorId: "operator", source: "unverified" });
    expect(brokerAttributionRequiresOperator(guest)).toBe(false);
  });

  test("an unverified person claim, no claim, or the reserved id is refused, never recorded", () => {
    const local = { transport: "loopback" } as const;
    for (const claimedActorId of ["operator", "person-two", undefined, "", UNAUTHENTICATED_LOCAL_ACTOR_ID]) {
      expect(() => brokerAttributionFor({ claimedActorId, context: local, personActorIds: people })).toThrow(SenderUnverifiedError);
    }
    try {
      brokerAttributionFor({ claimedActorId: "operator", context: local, personActorIds: people });
    } catch (error) {
      expect(error).toMatchObject({ status: 403, code: "sender_unverified", detail: expect.stringContaining("named agent sender") });
    }
  });

  test("mesh with no claim and no peer key is refused", () => {
    expect(() => brokerAttributionFor({ context: { transport: "loopback" }, unverifiedPeer: true })).toThrow(SenderUnverifiedError);
    expect(brokerAttributionFor({ context: { transport: "remote", peer: { keyId: "key-a", tier: "control" } }, unverifiedPeer: true }).actorId).toBe("key-a");
  });

  test("an unverified agent keeps its own claimed identity, not a user identity", () => {
    expect(brokerAttributionFor({ claimedActorId: "fabric", context: { transport: "loopback" }, personActorIds: people })).toMatchObject({
      actorId: "fabric", rootActorId: "fabric", source: "unverified",
    });
  });

  test("local administration verifies the operator, not another person", () => {
    expect(brokerAttributionFor({ claimedActorId: "operator", context: { transport: "loopback", operator: true }, personActorIds: people })).toMatchObject({
      actorId: "operator", rootActorId: "operator", source: "local-admin",
    });
    expect(() => brokerAttributionFor({ claimedActorId: "person-two", context: { transport: "loopback", operator: true }, personActorIds: people }))
      .toThrow(SenderUnverifiedError);
    expect(brokerAttributionFor({ context: { transport: "loopback", operator: true }, personActorIds: people })).toMatchObject({
      actorId: "operator", source: "local-admin",
    });
  });

  test("a scoped principal overrides a claimed operator and carries the root", () => {
    const scoped = { networkId: "network", principalId: "person-principal", deviceId: "device", delegation: {} as never };
    expect(brokerAttributionFor({ claimedActorId: "operator", context: { transport: "remote", scoped }, personActorIds: people })).toMatchObject({
      actorId: "person-principal", rootActorId: "person-principal", source: "scoped", claimedActorId: "operator",
    });
  });

  test("mesh identities stay stable without becoming verified people", () => {
    for (const personActorIds of [new Set<string>(), people]) {
      expect(brokerAttributionFor({ claimedActorId: "operator", context: { transport: "loopback", operator: true }, personActorIds, unverifiedPeer: true })).toEqual({
        actorId: "operator", rootActorId: "operator", source: "unverified",
      });
    }
  });

  test("a runtime parent carries the original actor through delegation", () => {
    const parent = { actorId: "operator", rootActorId: "operator", source: "local-admin" as const };
    const child = brokerAttributionFor({ claimedActorId: "fabric", context: { transport: "loopback" }, personActorIds: people, parent });
    expect(child).toMatchObject({ actorId: "fabric", rootActorId: "operator", source: "unverified" });
    expect(brokerAttributionFromMetadata({ attribution: child })).toEqual(child);
    expect(brokerAttributionFromMetadata({ attribution: { actorId: "operator" } })).toBeUndefined();
  });

  test("only the verified ingress context names a mesh peer, and parents carry the first one", () => {
    const peer = (keyId: string) => ({ transport: "remote" as const, peer: { keyId, tier: "control" as const } });
    const ask = brokerAttributionFor({ claimedActorId: "fabric", context: peer("key-a"), unverifiedPeer: true });
    expect(ask).toEqual({ actorId: "fabric", rootActorId: "fabric", source: "unverified", peerKeyId: "key-a", rootPeerKeyId: "key-a" });
    expect(brokerAttributionFromMetadata({ attribution: ask })).toEqual(ask);
    const local = brokerAttributionFor({ claimedActorId: "worker", context: { transport: "loopback" }, parent: ask });
    expect(local).toMatchObject({ rootPeerKeyId: "key-a" });
    expect(local).not.toHaveProperty("peerKeyId");
    expect(brokerAttributionFor({ claimedActorId: "fabric", context: peer("key-b"), parent: local }))
      .toMatchObject({ peerKeyId: "key-b", rootPeerKeyId: "key-a" });
  });
});
