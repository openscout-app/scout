import { describe, expect, test } from "bun:test";
import {
  isSelfTargetedControl,
  resolveSessionControlAuthority,
  type SuperuserProofVerifier,
} from "./session-control-authority.js";
import type { RuntimeHttpRequestLike } from "./portable-types.js";

function req(
  transportContext: RuntimeHttpRequestLike["transportContext"],
  headers: Record<string, string> = {},
): RuntimeHttpRequestLike {
  return { method: "POST", url: "/v1/sessions/sess-target/control", headers, transportContext };
}

describe("3-tier session control authority", () => {
  test("Tier 1 guest/sharing/restricted/anonymous callers are denied by default", async () => {
    const deniedContexts: Array<{ ctx: RuntimeHttpRequestLike["transportContext"]; restricted?: boolean; mesh?: boolean }> = [
      { ctx: { transport: "remote", guest: { keyId: "g1", grantId: "gr1" } } },
      { ctx: { transport: "loopback", scoped: { networkId: "n1", deviceId: "d1", principalId: "p1" } } },
      { ctx: { transport: "remote", peer: { keyId: "p1", tier: "observe" } }, mesh: true },
      { ctx: { transport: "loopback" } },
      { ctx: { transport: "loopback", operator: true }, restricted: true },
    ];
    for (const item of deniedContexts) {
      const decision = await resolveSessionControlAuthority({
        request: req(item.ctx),
        operatorActorId: "operator",
        restricted: Boolean(item.restricted),
        mesh: Boolean(item.mesh),
      });
      expect(decision.allowed).toBe(false);
      expect(decision.allowUiFallback).toBe(false);
      expect(decision.allowPolicyMutation).toBe(false);
    }
  });

  test("Tier 1 control-tier mesh peer gets protocol-only access with zero GUI fallback", async () => {
    const decision = await resolveSessionControlAuthority({
      request: req({ transport: "remote", peer: { keyId: "peer-key", tier: "control" } }),
      operatorActorId: "operator",
      restricted: false,
      mesh: true,
    });
    expect(decision).toMatchObject({
      allowed: true,
      tier: "guest",
      remoteControlPeer: true,
      allowUiFallback: false,
      allowPolicyMutation: false,
    });
  });

  test("Tier 2 local_operator grants fleet parity to verified operator and live unrestricted local sessions without person spoofing", async () => {
    const op = await resolveSessionControlAuthority({
      request: req({ transport: "loopback", operator: true }),
      operatorActorId: "operator",
      restricted: false,
      mesh: false,
    });
    expect(op).toMatchObject({
      allowed: true,
      tier: "local_operator",
      allowUiFallback: true,
      allowPolicyMutation: false,
      attribution: { actorId: "operator", source: "local-admin" },
    });

    const liveSessions = new Set(["sess-caller-1"]);
    const fleetSession = await resolveSessionControlAuthority({
      request: req({ transport: "loopback" }, { "x-openscout-caller-session-id": "sess-caller-1" }),
      operatorActorId: "operator",
      personActorIds: new Set(["person-1"]),
      restricted: false,
      mesh: false,
      claimedActorId: "studio-list-study",
      isVerifiedLocalSession: (id) => liveSessions.has(id),
    });
    expect(fleetSession).toMatchObject({
      allowed: true,
      tier: "local_operator",
      allowUiFallback: true,
      allowPolicyMutation: false,
      requesterSessionId: "sess-caller-1",
      attribution: { actorId: "studio-list-study", source: "unverified" },
    });

    // Attempting to spoof person/operator actor ID from a local fleet session is refused.
    const spoof = await resolveSessionControlAuthority({
      request: req({ transport: "loopback" }, { "x-openscout-caller-session-id": "sess-caller-1" }),
      operatorActorId: "operator",
      personActorIds: new Set(["person-1"]),
      restricted: false,
      mesh: false,
      claimedActorId: "person-1",
      isVerifiedLocalSession: (id) => liveSessions.has(id),
    });
    expect(spoof.allowed).toBe(false);
    expect(spoof.denialCode).toBe("person_actor_spoof");

    // Restricted local session (e.g. st1 / managed policy) gets zero fleet parity.
    const restrictedFleet = await resolveSessionControlAuthority({
      request: req({ transport: "loopback" }, { "x-openscout-caller-session-id": "sess-caller-1" }),
      operatorActorId: "operator",
      restricted: true,
      mesh: false,
      isVerifiedLocalSession: (id) => liveSessions.has(id),
    });
    expect(restrictedFleet.allowed).toBe(false);
  });

  test("Tier 3 superuser requires a verified cryptographic non-file proof", async () => {
    const verifier: SuperuserProofVerifier = (proof) =>
      proof.kind === "keychain_acl" && proof.token === "signed-ok"
        ? { valid: true, subject: "local-operator", kind: "keychain_acl" }
        : { valid: false, reason: "bad_signature" };

    // Plaintext/unknown kind is rejected fail-closed.
    const badKind = await resolveSessionControlAuthority({
      request: req({ transport: "unix-socket", operator: true }, {
        "x-openscout-superuser-proof-kind": "plaintext_file",
        "x-openscout-superuser-proof": "signed-ok",
      }),
      operatorActorId: "operator",
      restricted: false,
      mesh: false,
      verifySuperuserProof: verifier,
    });
    expect(badKind.allowed).toBe(false);
    expect(badKind.denialCode).toBe("invalid_superuser_proof");

    const ok = await resolveSessionControlAuthority({
      request: req({ transport: "unix-socket", operator: true }, {
        "x-openscout-superuser-proof-kind": "keychain_acl",
        "x-openscout-superuser-proof": "signed-ok",
      }),
      operatorActorId: "operator",
      restricted: false,
      mesh: false,
      verifySuperuserProof: verifier,
    });
    expect(ok).toMatchObject({
      allowed: true,
      tier: "superuser",
      allowUiFallback: true,
      allowPolicyMutation: true,
    });
  });

  test("isSelfTargetedControl blocks direct self-targeting and actor/session aliases", () => {
    expect(isSelfTargetedControl({ targetSessionId: "s-1", requesterSessionId: "s-1" })).toBe(true);
    expect(isSelfTargetedControl({
      targetSessionId: "ep-1",
      knownTargetSessionIds: ["s-native-1"],
      requesterSessionId: "s-native-1",
    })).toBe(true);
    expect(isSelfTargetedControl({
      targetSessionId: "s-2",
      targetAgentId: "agent-a",
      actorId: "agent-a",
    })).toBe(true);
    expect(isSelfTargetedControl({
      targetSessionId: "s-2",
      targetAgentId: "agent-b",
      actorId: "agent-a",
      requesterSessionId: "s-1",
    })).toBe(false);
  });
});
